import { GetCommandInvocationCommand, SendCommandCommand } from '@aws-sdk/client-ssm';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, type addArtifactResources } from './artifacts.js';
import { type addEnvironmentCloud, type addVersionCloud, gatewayValues } from './cloud_resources.js';
import type { DesiredContext } from './context.js';
import type { addL2Resources } from './l2_resources.js';
import { type Phase, digest, json } from './plan.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';
import { type SecretRef, resolverDbSchema, runtimeEnvironmentName } from './spec.js';

export async function hostCommand(context: DesiredContext, instance: string, commands: string[]): Promise<string> {
  const pending = `SSM ${instance} ${Date.now()}`;
  context.pendingOperations.add(pending);
  const sent = await context.aws.ssm.send(
    new SendCommandCommand({
      InstanceIds: [instance],
      DocumentName: 'AWS-RunShellScript',
      TimeoutSeconds: 900,
      Parameters: { commands: ['cloud-init status --wait > /dev/null', ...commands], executionTimeout: ['900'] },
      Comment: 'Oxide desired service postconditions',
    }),
  );
  if (!sent.Command?.CommandId) {
    throw new Error('SSM did not return a command ID.');
  }
  const deadline = Date.now() + 16 * 60 * 1000;
  while (Date.now() < deadline) {
    try {
      const result = await context.aws.ssm.send(
        new GetCommandInvocationCommand({ CommandId: sent.Command.CommandId, InstanceId: instance }),
      );
      if (result.Status === 'Success') {
        context.pendingOperations.delete(pending);
        return result.StandardOutputContent ?? '';
      }
      if (['Failed', 'Cancelled', 'TimedOut'].includes(result.Status ?? '')) {
        context.pendingOperations.delete(pending);
        throw new Error(
          `Service command ${sent.Command.CommandId} failed on ${instance}. Inspect the host before retrying.`,
        );
      }
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'InvocationDoesNotExist') {
        throw error;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
  throw new Error(`SSM command ${sent.Command.CommandId} is still pending. Inspect it before retrying.`);
}

async function addService(
  resources: Resources,
  context: DesiredContext,
  options: {
    id: string;
    service: 'oxide-account-service' | 'oxide-resolver-watcher' | 'oxide-relayer' | 'oxide-resolver-gateway';
    phase: Phase;
    dependencies: string[];
    image: () => Promise<string | null>;
    instance: () => Promise<string | undefined>;
    values: Record<string, string>;
    secrets: Record<string, SecretRef>;
    port?: number;
  },
) {
  const secrets = Object.fromEntries(
    await Promise.all(
      Object.entries(options.secrets).map(async ([name, ref]) => [name, (await context.secret(ref)).identity]),
    ),
  );
  const unit = readFileSync(path.join(REPO_ROOT, `deploy/services/systemd/${options.service}.service`), 'utf8');
  const stage = readFileSync(path.join(REPO_ROOT, 'deploy/services/aws/host_stage.sh'), 'utf8');
  const runner = readFileSync(path.join(REPO_ROOT, 'deploy/services/aws/desired_host.py'), 'utf8');
  const execute = async (operation: 'observe' | 'apply') => {
    const instance = await options.instance();
    const image = await options.image();
    if (!instance || !image) {
      return { state: null, complete: false };
    }
    const payload = Buffer.from(
      JSON.stringify({
        service: options.service,
        image,
        region: context.spec.aws.region,
        values: options.values,
        secrets,
        unit,
        stage,
        port: options.port,
      }),
    ).toString('base64');
    const command = `printf '%s' '${Buffer.from(runner).toString('base64')}' | base64 -d | python3 - '${operation}' '${payload}'`;
    const result = JSON.parse(await hostCommand(context, instance, [command])) as {
      state: string | null;
      complete: boolean;
    };
    if (typeof result.complete !== 'boolean' || (result.state !== null && !/^[0-9a-f]{64}$/.test(result.state))) {
      throw new Error('The host returned an invalid service observation.');
    }
    return result;
  };
  return resources.add({
    declaration: {
      id: options.id,
      kind: 'service',
      phase: options.phase,
      operation: 'converge',
      dependencies: options.dependencies.sort(),
      inputs: json({
        service: options.service,
        values: options.values,
        secrets,
        port: options.port ?? null,
        unitDigest: digest(unit),
        runnerDigest: digest(runner),
        stageDigest: digest(stage),
      }),
    },
    observe: async () => ({
      ...(await execute('observe')),
      delta: { service: options.service, image: await options.image() },
    }),
    apply: async () => {
      if (!(await execute('apply')).complete) {
        throw new Error('The host service is not ready.');
      }
    },
  });
}

export async function addAccountService(
  resources: Resources,
  context: DesiredContext,
  artifacts: Awaited<ReturnType<typeof addArtifactResources>>,
  cloud: Awaited<ReturnType<typeof addEnvironmentCloud>>,
) {
  const { spec } = context;
  await context.signer(spec.services.domainOwner);
  const values: Record<string, string> = {
    OXIDE_ACCOUNT_HTTP_HOST: '0.0.0.0',
    OXIDE_ACCOUNT_HTTP_PORT: '8082',
    OXIDE_ACCOUNT_CHAIN_ID: spec.l1.chainId,
    OXIDE_ACCOUNT_NAME_REGISTRY: context.contracts.nameRegistry.address,
    OXIDE_ACCOUNT_FACTORY: context.contracts.accountFactory.address,
    OXIDE_HOST_LOG_GROUP: `/oxide/${spec.environment}/account-service`,
    OXIDE_HOST_LOG_STREAM: runtimeEnvironmentName(spec),
  };
  const secrets: Record<string, SecretRef> = {
    OXIDE_ACCOUNT_L1_RPC_URL: spec.l1.rpc,
    OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY: spec.services.domainOwner.key,
  };
  if (spec.services.account.sponsor === 'pimlico') {
    secrets.OXIDE_ACCOUNT_PIMLICO_API_KEY = spec.services.account.apiKey;
    if (spec.services.account.policyId) {
      values.OXIDE_ACCOUNT_PIMLICO_SPONSORSHIP_POLICY_ID = spec.services.account.policyId;
    }
  } else {
    if (!context.contracts.paymaster) {
      throw new Error('Local account sponsorship requires a paymaster.');
    }
    await context.signer(spec.services.account.bundler);
    await context.signer(spec.services.account.paymasterSigner);
    values.OXIDE_ACCOUNT_PAYMASTER = context.contracts.paymaster.address;
    secrets.OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY = spec.services.account.paymasterSigner.key;
    secrets.OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY = spec.services.account.bundler.key;
  }
  return addService(resources, context, {
    id: 'environment/services/accounts',
    service: 'oxide-account-service',
    phase: 'converge',
    dependencies: [
      cloud.id,
      artifacts.shared.account.id,
      'environment/contracts/nameRegistry',
      'environment/contracts/accountFactory',
    ],
    instance: async () => (await cloud.read()).ids['aws_instance.services'],
    image: artifacts.shared.account.read,
    values,
    secrets,
    port: 8082,
  });
}

/** The gateway host: the Lambda gateway's image and settings on a larger EC2 instance, which CloudFront tries first. */
export function addGatewayHostService(
  resources: Resources,
  context: DesiredContext,
  artifacts: Awaited<ReturnType<typeof addArtifactResources>>,
  cloud: Awaited<ReturnType<typeof addEnvironmentCloud>>,
): Promise<string | undefined> {
  const { spec } = context;
  const host = spec.services.gatewayHost;
  if (!host) {
    return Promise.resolve(undefined);
  }
  return addService(resources, context, {
    id: 'environment/services/gateway',
    service: 'oxide-resolver-gateway',
    phase: 'converge',
    dependencies: [
      cloud.id,
      artifacts.shared.resolver.id,
      'environment/contracts/nameRegistry',
      'environment/contracts/sipaResolver',
      'environment/contracts/sipaFactory',
    ],
    instance: async () => (await cloud.read()).ids['aws_instance.gateway_host[0]'],
    image: artifacts.shared.resolver.read,
    port: 8081,
    values: {
      ...gatewayValues(context, {
        httpHost: '0.0.0.0',
        proverThreads: host.proverThreads,
        otelEndpoint: artifacts.bootstrap['otel/collector-endpoint'],
      }),
      OXIDE_HOST_LOG_GROUP: `/oxide/${spec.environment}/resolver-gateway-host`,
      OXIDE_HOST_LOG_STREAM: runtimeEnvironmentName(spec),
    },
    secrets: {
      OXIDE_RESOLVER_PRIVATE_KEY: spec.services.resolverCircuitKey,
      OXIDE_RESOLVER_DB_URL: spec.services.databaseUrl,
      OXIDE_RESOLVER_REDIS_URL: spec.services.redisUrl,
      OXIDE_RESOLVER_L1_RPC_URL: spec.l1.rpc,
    },
  });
}

export async function addLabelServices(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  options: {
    artifacts: Awaited<ReturnType<typeof addArtifactResources>>;
    environment: Awaited<ReturnType<typeof addEnvironmentCloud>>;
    cloud: Awaited<ReturnType<typeof addVersionCloud>>;
    l2: Awaited<ReturnType<typeof addL2Resources>>;
    manifestId: string;
    fleetId: string;
  },
) {
  const { spec } = context;
  const relayer = label.config.relayer
    ? await addRelayerService(resources, context, label, label.config.relayer, options)
    : undefined;
  if (label.version !== spec.activeLabel) {
    return { relayer, watcher: undefined };
  }
  const secrets: Record<string, SecretRef> = {
    OXIDE_RESOLVER_PRIVATE_KEY: spec.services.resolverCircuitKey,
    OXIDE_RESOLVER_L1_RPC_URL: spec.l1.rpc,
    OXIDE_RESOLVER_DB_URL: spec.services.databaseUrl,
    OXIDE_RESOLVER_REDIS_URL: spec.services.redisUrl,
    OXIDE_RESOLVER_L2_ACCOUNT_SECRET: label.config.resolver.key,
  };
  if (label.config.aztecNodeApiKey) {
    secrets.OXIDE_RESOLVER_AZTEC_NODE_API_KEY = label.config.aztecNodeApiKey;
  }
  const schema = resolverDbSchema(spec, context.contracts.nameRegistry.address);
  const otelEndpoint = options.artifacts.bootstrap['otel/collector-endpoint'];
  const watcher = await addService(resources, context, {
    id: `labels/${label.version}/services/watcher`,
    service: 'oxide-resolver-watcher',
    phase: 'cutover',
    dependencies: [
      options.environment.id,
      options.manifestId,
      options.l2.accounts.get('resolver')!.id,
      options.l2.ids.broadcaster,
      options.fleetId,
      options.artifacts.shared.resolver.id,
    ],
    instance: async () => (await options.environment.read()).ids['aws_instance.services'],
    image: options.artifacts.shared.resolver.read,
    port: 8083,
    values: {
      OXIDE_RESOLVER_MODE: 'watcher',
      OXIDE_RESOLVER_HTTP_HOST: '0.0.0.0',
      OXIDE_RESOLVER_HTTP_PORT: '8083',
      OXIDE_RESOLVER_PROXY_KIND: 'none',
      OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS: context.contracts.nameRegistry.address,
      ...(schema ? { OXIDE_RESOLVER_DB_SCHEMA: schema } : {}),
      OXIDE_RESOLVER_ADDRESS: context.contracts.sipaResolver.address,
      OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS: context.contracts.sipaFactory.address,
      OXIDE_RESOLVER_DEPOSIT_TOKENS: spec.l1.token.address,
      OXIDE_RESOLVER_DATA_DIR: `/var/lib/oxide-resolver-watcher/${label.version}`,
      OXIDE_RESOLVER_AZTEC_NODE_URL: label.config.aztecNodeUrl,
      OXIDE_RESOLVER_BROADCASTER_ADDRESS: label.l2.broadcaster.instance.address,
      OXIDE_RESOLVER_L2_ACCOUNT_SALT: label.config.resolver.salt,
      OXIDE_RESOLVER_OPERATION_EXECUTOR: label.predicted.addresses.operationExecutor,
      OXIDE_RESOLVER_DEPOSIT_SUBSIDY: label.predicted.addresses.depositSubsidy,
      OXIDE_HOST_LOG_GROUP: `/oxide/${spec.environment}/resolver-watcher`,
      OXIDE_HOST_LOG_STREAM: label.version,
      ...(otelEndpoint
        ? {
            OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: otelEndpoint,
            OTEL_RESOURCE_ATTRIBUTES: `deployment.environment.name=${runtimeEnvironmentName(spec)},service.version=${label.version}`,
          }
        : {}),
    },
    secrets,
  });
  return { relayer, watcher };
}

async function addRelayerService(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  relayer: NonNullable<ResolvedLabel['config']['relayer']>,
  options: Parameters<typeof addLabelServices>[3],
) {
  const { spec } = context;
  const artifact = options.artifacts.versions.get(label.version)!;
  if (relayer.signer) {
    await context.signer(relayer.signer);
  }
  const relayerValues: Record<string, string> = {
    OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: spec.manifest.publicUrl,
    OXIDE_PORTAL: label.predicted.addresses.portal,
    AZTEC_NODE_URL: label.config.aztecNodeUrl,
    OXIDE_RELAYER_SIGNER: 'env',
    OXIDE_RELAYER_STATE_PATH: '/var/lib/oxide-relayer/oxide-relayer-{portal}.sqlite3',
    OXIDE_RELAYER_MODES: relayer.modes.join(','),
    OXIDE_RELAYER_ALLOW_UNPROFITABLE: String(relayer.allowUnprofitable),
    OXIDE_HOST_LOG_GROUP: `/oxide/${spec.environment}/relayer`,
    OXIDE_HOST_LOG_STREAM: label.version,
  };
  const otelEndpoint = options.artifacts.bootstrap['otel/collector-endpoint'];
  if (otelEndpoint) {
    relayerValues.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = otelEndpoint;
  }
  if (relayer.proverNodeUrl) {
    relayerValues.OXIDE_RELAYER_PROVER_NODE_URL = relayer.proverNodeUrl;
  }
  if (spec.l1.priorityFeeGwei) {
    relayerValues.OXIDE_RELAYER_L1_MIN_PRIORITY_FEE_GWEI = spec.l1.priorityFeeGwei;
  }
  if (relayer.disableSubmission) {
    relayerValues.DISABLE_SUBMISSION = 'true';
  }
  const relayerSecrets: Record<string, SecretRef> = { READ_L1_RPC_URL: spec.l1.rpc };
  if (relayer.signer) {
    relayerSecrets.L1_PRIVATE_KEY = relayer.signer.key;
  }
  if (label.config.aztecNodeApiKey) {
    relayerSecrets.AZTEC_NODE_API_KEY = label.config.aztecNodeApiKey;
  }
  return addService(resources, context, {
    id: `labels/${label.version}/services/relayer`,
    service: 'oxide-relayer',
    phase: 'publish',
    dependencies: [options.cloud.id, options.manifestId, options.fleetId, ...artifact.ids],
    instance: async () => (await options.cloud.read()).ids['aws_instance.relayer[0]'],
    image: async () => (await artifact.read()).images.relayer,
    values: relayerValues,
    secrets: relayerSecrets,
  });
}
