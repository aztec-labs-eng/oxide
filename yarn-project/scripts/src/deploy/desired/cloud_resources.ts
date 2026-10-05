import { AutoScalingClient, DescribeAutoScalingGroupsCommand } from '@aws-sdk/client-auto-scaling';
import { DescribeInstancesCommand, EC2Client } from '@aws-sdk/client-ec2';
import { DescribeLoadBalancersCommand, ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { GetFunctionCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';

import { CORE_ADDRESSES, versionStateKey } from '../../fleet/version_infra.js';
import { REPO_ROOT, type addArtifactResources } from './artifacts.js';
import type { DesiredContext } from './context.js';
import { observeContract } from './l1_resources.js';
import { applyCreate2Contract } from './l1_tuple.js';
import type { addL2Resources } from './l2_resources.js';
import { type Json, type SavedPlan, json } from './plan.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';
import { runtimeInputs } from './runtime_inputs.js';
import { resolverDbSchema, runtimeEnvironmentName, runtimeGeneration } from './spec.js';
import { predictTeeRegistry } from './tee_registry.js';
import {
  type TerraformPlan,
  TerraformPlanSchema,
  applyTerraformPlan,
  oxideTerraformTarget,
  saveTerraformPlan,
  terraformState,
} from './terraform.js';

export function rootOwnership(addresses: string[], core: readonly string[], foreign: string[]): string | undefined {
  if (foreign.length) {
    return `Resources exist outside this Terraform state: ${foreign.join(', ')}. Import them before applying.`;
  }
  if (
    addresses.length &&
    !addresses.includes('terraform_data.ownership') &&
    !core.every(address => addresses.includes(address))
  ) {
    return 'This Terraform state contains an incomplete legacy import. Complete the import first.';
  }
  return undefined;
}

export async function findHost(context: DesiredContext, name: string): Promise<string | undefined> {
  const ec2 = new EC2Client({ region: context.spec.aws.region, credentials: context.credentials });
  const ids: string[] = [];
  let token: string | undefined;
  do {
    const response = await ec2.send(
      new DescribeInstancesCommand({
        Filters: [
          { Name: 'tag:Name', Values: [name] },
          { Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'stopped', 'shutting-down'] },
        ],
        NextToken: token,
      }),
    );
    ids.push(...(response.Reservations ?? []).flatMap(r => (r.Instances ?? []).map(i => i.InstanceId!)));
    token = response.NextToken;
  } while (token);
  ec2.destroy();
  if (ids.length > 1) {
    throw new Error(`More than one host is named ${name}: ${ids.join(', ')}.`);
  }
  return ids[0];
}

async function fleetForeign(context: DesiredContext, version: string, ids: Record<string, string>): Promise<string[]> {
  const config = { region: context.spec.aws.region, credentials: context.credentials };
  const name = `oxide-tee-${context.spec.environment}-${version}`;
  const asg = new AutoScalingClient(config);
  const elb = new ElasticLoadBalancingV2Client(config);
  const lambda = new LambdaClient(config);
  try {
    const groups = await asg.send(new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [name] }));
    const foreign = (groups.AutoScalingGroups ?? [])
      .filter(g => g.AutoScalingGroupName !== ids['aws_autoscaling_group.fleet'])
      .map(g => g.AutoScalingGroupName!);
    try {
      const lbs = await elb.send(new DescribeLoadBalancersCommand({ Names: [name] }));
      foreign.push(
        ...(lbs.LoadBalancers ?? [])
          .filter(lb => lb.LoadBalancerArn !== ids['aws_lb.fleet'])
          .map(lb => lb.LoadBalancerArn!),
      );
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'LoadBalancerNotFoundException') {
        throw error;
      }
    }
    try {
      const fn = await lambda.send(
        new GetFunctionCommand({ FunctionName: `oxide-tee-registrar-${context.spec.environment}-${version}` }),
      );
      if (fn.Configuration?.FunctionName !== ids['aws_lambda_function.registrar']) {
        foreign.push(fn.Configuration?.FunctionName ?? 'registrar');
      }
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'ResourceNotFoundException') {
        throw error;
      }
    }
    const host = await findHost(context, `oxide-relayer-${context.spec.environment}-${version}-host`);
    if (host && host !== ids['aws_instance.relayer[0]']) {
      foreign.push(host);
    }
    return foreign;
  } finally {
    asg.destroy();
    elb.destroy();
    lambda.destroy();
  }
}

export async function addVersionCloud(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  options: {
    artifacts: Awaited<ReturnType<typeof addArtifactResources>>;
    l2: Awaited<ReturnType<typeof addL2Resources>>;
    dependencies: string[];
    planDirectory: string;
    savedPlan?: SavedPlan;
  },
) {
  const artifacts = options.artifacts.versions.get(label.version)!;
  const refs = await artifacts.read();
  const teeRegistry = refs.enclave
    ? predictTeeRegistry(context.spec, label.config.rollupVersion, refs.enclave.pcr0)
    : undefined;
  const signer = await context.signer(context.spec.l1.deployer);
  // The infrastructure publishes the registry's address to the registrar, so the registry is deployed first.
  const teeRegistryDeploy = resources.add({
    declaration: {
      id: `labels/${label.version}/l1/tee-registry`,
      kind: 'l1-contract',
      operation: 'converge',
      dependencies: [artifacts.ids[0]],
      inputs: {
        address: teeRegistry?.address.toLowerCase() ?? null,
        immutables: teeRegistry?.immutables ?? null,
        signer: signer.identity,
      },
    },
    observe: async () =>
      teeRegistry
        ? await observeContract(context.client, teeRegistry.address, teeRegistry.immutables)
        : {
            state: null,
            complete: false,
            blocked: 'Build the enclave artifact before deploying the TeeRegistry.',
            delta: { pcr0: null },
          },
    apply: async () => {
      if (!teeRegistry) {
        throw new Error('No enclave measurement.');
      }
      await applyCreate2Contract(
        { publicClient: context.client, walletClient: signer.wallet, account: signer.account.address },
        { name: 'TeeRegistry', ...teeRegistry },
      );
    },
  });
  const runtime = await runtimeInputs(context, label, options.l2, teeRegistry?.address);
  const id = `labels/${label.version}/infrastructure`;
  const stateKey = versionStateKey(context.spec.environment, label.version);
  const variables: Record<string, Json> | undefined =
    refs.enclave && refs.bundleS3Key && refs.images.proxy && refs.images.router && refs.images.registrar
      ? {
          ['deployment_env']: context.spec.environment,
          ['account_id']: context.spec.aws.accountId,
          ['version_name']: label.version,
          ['instance_type']: label.config.fleet.instanceType,
          ['max_size']: label.config.fleet.maxSize,
          ['router_count']: label.config.fleet.routerCount,
          ['drain_grace_seconds']: label.config.fleet.drainGraceSeconds,
          ['deregister_settle_seconds']: label.config.fleet.deregisterSettleSeconds,
          ['fee_juice_low_threshold']: label.config.fleet.feeJuiceLowThreshold,
          ['https_required']: label.config.fleet.httpsRequired,
          ['eif_s3_key']: refs.enclave.eifS3Key,
          ['eif_sha256']: refs.enclave.eifSha256,
          ['bundle_s3_key']: refs.bundleS3Key,
          ['proxy_image']: refs.images.proxy,
          ['router_image']: refs.images.router,
          ['registrar_image']: refs.images.registrar,
          ['manage_relayer']: label.config.relayer !== undefined,
          ['runtime_inputs']: JSON.stringify(runtime),
          pcr0: refs.enclave.pcr0,
          ...(context.spec.l1.priorityFeeGwei ? { ['l1_priority_fee_gwei']: context.spec.l1.priorityFeeGwei } : {}),
        }
      : undefined;
  let planned: TerraformPlan | undefined;
  let blocked: string | undefined;
  const capture = async () => {
    planned = undefined;
    const state = await terraformState(oxideTerraformTarget(context), stateKey);
    blocked = rootOwnership(state.addresses, CORE_ADDRESSES, await fleetForeign(context, label.version, state.ids));
    if (blocked || !variables) {
      return;
    }
    mkdirSync(options.planDirectory, { recursive: true, mode: 0o700 });
    const base = mkdtempSync(path.join(options.planDirectory, `${label.version}-`));
    planned = await saveTerraformPlan(
      oxideTerraformTarget(context),
      path.join(REPO_ROOT, 'infra/version'),
      path.join(base, 'root'),
      stateKey,
      variables,
    );
    if (planned.changes.some(change => change.actions.includes('delete'))) {
      blocked =
        'This plan replaces or deletes infrastructure. Complete a retirement or replacement review before applying.';
    }
  };
  resources.add({
    declaration: {
      id,
      kind: 'terraform',
      operation: 'converge',
      dependencies: [...artifacts.ids, ...options.dependencies, teeRegistryDeploy].sort(),
      inputs: json({
        stateKey,
        fleet: label.config.fleet,
        runtime,
        artifactIds: artifacts.ids,
        priorityFeeGwei: context.spec.l1.priorityFeeGwei ?? null,
      }),
    },
    observe: async () => {
      await capture();
      const state = await terraformState(oxideTerraformTarget(context), stateKey);
      return {
        state: json(state.pin),
        applyGuard: planned?.priorManagedDigest ?? null,
        complete: Boolean(planned && !planned.changes.length && !blocked),
        ...(blocked
          ? { blocked }
          : !variables
            ? {
                blocked:
                  'Apply an artifact target plan, then save a new deployment plan with the stored image digests.',
              }
            : {}),
        delta: json({ terraform: planned ?? null, runtimeSecretReferences: runtime.secrets }),
      };
    },
    apply: async () => {
      const saved = options.savedPlan?.nodes.find(n => n.resource.id === id)?.baseline.delta;
      if (!saved || typeof saved !== 'object' || Array.isArray(saved) || !saved.terraform || !variables) {
        throw new Error('The saved plan has no executable Terraform binary.');
      }
      await applyTerraformPlan(oxideTerraformTarget(context), TerraformPlanSchema.parse(saved.terraform), variables);
      await capture();
    },
  });
  return { id, stateKey, read: () => terraformState(oxideTerraformTarget(context), stateKey) };
}

export async function addEnvironmentCloud(
  resources: Resources,
  context: DesiredContext,
  options: {
    artifacts: Awaited<ReturnType<typeof addArtifactResources>>;
    planDirectory: string;
    savedPlan?: SavedPlan;
  },
) {
  const { spec } = context;
  const bootstrap = options.artifacts.bootstrap;
  const generation = runtimeGeneration(spec);
  const stateKey = generation
    ? `oxide-infra/${spec.environment}/generations/${generation}/terraform.tfstate`
    : `oxide-infra/${spec.environment}/environment/terraform.tfstate`;
  const hostName = generation
    ? `oxide-svc-${spec.environment}-${generation}-host`
    : `oxide-svc-${spec.environment}-host`;
  const gatewayName = bootstrap[`${generation ? 'generation/' : ''}resolver-gateway/function-name`];
  if (!gatewayName) {
    throw new Error('Apply the bootstrap for this runtime generation before planning its services.');
  }
  const gatewayUrl = bootstrap[`${generation ? 'generation/' : ''}resolver-gateway/public-url`];
  if (gatewayUrl !== spec.manifest.resolverGatewayUrl) {
    throw new Error('The desired resolver URL must match the bootstrap gateway for this generation.');
  }
  const id = 'environment/infrastructure';
  const schema = resolverDbSchema(spec, context.contracts.nameRegistry.address);
  const environment: Record<string, string> = {
    OXIDE_RESOLVER_MODE: 'gateway',
    OXIDE_RESOLVER_HTTP_HOST: '127.0.0.1',
    OXIDE_RESOLVER_HTTP_PORT: '8081',
    OXIDE_RESOLVER_PROXY_KIND: 'cloudfront',
    OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS: context.contracts.nameRegistry.address,
    ...(schema ? { OXIDE_RESOLVER_DB_SCHEMA: schema } : {}),
    OXIDE_RESOLVER_ADDRESS: context.contracts.sipaResolver.address,
    OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS: context.contracts.sipaFactory.address,
    OXIDE_RESOLVER_DEPOSIT_TOKENS: spec.l1.token.address,
    OXIDE_RESOLVER_PROVER_THREADS: String(spec.services.gatewayProverThreads),
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: bootstrap['otel/collector-endpoint'],
    OTEL_RESOURCE_ATTRIBUTES: `service.name=resolver-gateway,deployment.environment.name=${runtimeEnvironmentName(spec)}`,
  };
  for (const [key, ref] of Object.entries({
    OXIDE_RESOLVER_PRIVATE_KEY: spec.services.resolverCircuitKey,
    OXIDE_RESOLVER_DB_URL: spec.services.databaseUrl,
    OXIDE_RESOLVER_REDIS_URL: spec.services.redisUrl,
    OXIDE_RESOLVER_L1_RPC_URL: spec.l1.rpc,
  })) {
    if (ref.service !== 'secrets-manager') {
      throw new Error(`The Lambda gateway requires a Secrets Manager reference for ${key}.`);
    }
    const secret = await context.secret(ref);
    environment[`${key}_SECRET_ID`] = secret.identity.name;
    environment[`${key}_SECRET_VERSION_ID`] = secret.identity.version;
    if (secret.identity.jsonField) {
      environment[`${key}_SECRET_JSON_FIELD`] = secret.identity.jsonField;
    }
  }
  const image = await options.artifacts.shared.resolver.read();
  const variables: Record<string, Json> | undefined = image
    ? {
        ['account_id']: spec.aws.accountId,
        ['deployment_env']: spec.environment,
        ['generation']: generation,
        ['gateway_image']: image,
        ['gateway_environment']: environment,
        ['kms_key_arn']: spec.manifest.kmsKeyArn,
        ['gateway_memory_mb']: spec.services.gatewayMemoryMb,
        ['gateway_timeout_seconds']: spec.services.gatewayTimeoutSeconds,
        ['gateway_concurrency']: spec.services.gatewayConcurrency,
        ['gateway_provisioned_concurrency']: spec.services.gatewayProvisionedConcurrency ?? 0,
      }
    : undefined;
  let planned: TerraformPlan | undefined;
  let blocked: string | undefined;
  const capture = async () => {
    planned = undefined;
    const state = await terraformState(oxideTerraformTarget(context), stateKey);
    const foreign: string[] = [];
    const host = await findHost(context, hostName);
    if (host && host !== state.ids['aws_instance.services']) {
      foreign.push(host);
    }
    const lambda = new LambdaClient({ region: spec.aws.region, credentials: context.credentials });
    try {
      const fn = await lambda.send(new GetFunctionCommand({ FunctionName: gatewayName }));
      if (fn.Configuration?.FunctionName !== state.ids['aws_lambda_function.gateway']) {
        foreign.push(fn.Configuration?.FunctionName ?? 'gateway');
      }
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'ResourceNotFoundException') {
        throw error;
      }
    } finally {
      lambda.destroy();
    }
    blocked = rootOwnership(
      state.addresses,
      [
        'aws_instance.services',
        'aws_eip_association.services',
        'aws_lambda_function.gateway',
        'aws_lambda_alias.gateway_live',
        'aws_lambda_permission.gateway_api',
      ],
      foreign,
    );
    if (blocked || !variables) {
      return;
    }
    mkdirSync(options.planDirectory, { recursive: true, mode: 0o700 });
    const base = mkdtempSync(path.join(options.planDirectory, 'environment-'));
    planned = await saveTerraformPlan(
      oxideTerraformTarget(context),
      path.join(REPO_ROOT, 'infra/environment'),
      path.join(base, 'root'),
      stateKey,
      variables,
    );
    if (planned.changes.some(change => change.actions.includes('delete'))) {
      blocked = 'This plan replaces shared infrastructure. Review a separate host migration before applying.';
    }
  };
  resources.add({
    declaration: {
      id,
      kind: 'terraform',
      operation: 'converge',
      dependencies: [
        options.artifacts.shared.resolver.id,
        'environment/contracts/nameRegistry',
        'environment/contracts/sipaResolver',
        'environment/contracts/sipaFactory',
      ],
      inputs: {
        stateKey,
        environment,
        memory: spec.services.gatewayMemoryMb,
        timeout: spec.services.gatewayTimeoutSeconds,
        concurrency: spec.services.gatewayConcurrency,
        provisionedConcurrency: spec.services.gatewayProvisionedConcurrency ?? 0,
        kmsKeyArn: spec.manifest.kmsKeyArn,
        imageResource: options.artifacts.shared.resolver.id,
      },
    },
    observe: async () => {
      await capture();
      return {
        state: json((await terraformState(oxideTerraformTarget(context), stateKey)).pin),
        applyGuard: planned?.priorManagedDigest ?? null,
        complete: Boolean(planned && !planned.changes.length && !blocked),
        ...(blocked
          ? { blocked }
          : !variables
            ? { blocked: 'Build the resolver artifact, then save a deployment plan.' }
            : {}),
        delta: json({ terraform: planned ?? null }),
      };
    },
    apply: async () => {
      const saved = options.savedPlan?.nodes.find(n => n.resource.id === id)?.baseline.delta;
      if (!saved || typeof saved !== 'object' || Array.isArray(saved) || !saved.terraform || !variables) {
        throw new Error('The saved plan has no executable environment Terraform binary.');
      }
      await applyTerraformPlan(oxideTerraformTarget(context), TerraformPlanSchema.parse(saved.terraform), variables);
      await capture();
    },
  });
  return { id, stateKey, read: () => terraformState(oxideTerraformTarget(context), stateKey) };
}
