import { EthAddress } from '@aztec/foundation/eth-address';

import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { depositTokensFor } from '@oxide/l1-contracts';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEPLOY_DIR = path.join(REPO_ROOT, 'deploy');

/**
 * The version-specific half that flips the resolver watcher from staged-disabled to running. The deployment env
 * deploy stages without it (service disabled); the per-version cutover supplies it.
 */
export interface ResolverBroadcasterBlock {
  aztecNodeUrl: string;
  aztecNodeApiKey?: string;
  broadcasterAddress: string;
  l2AccountSecret: string;
  l2AccountSalt: string;
  operationExecutor: string;
  depositSubsidy?: string;
  /** Version-scoped so each version's published-note state stays isolated across cutovers. */
  dataDir: string;
  /** Cutover version, stamped as service.version on metrics and as the CloudWatch log stream. */
  version: string;
}

/**
 * Resolve the addresses + secrets `deployment-env-services-stage.sh` needs from the deployment env state and
 * run it. With no `resolver` block the resolver watcher is staged disabled (the deployment env deploy); with one
 * it starts against that version's Broadcaster config (the per-version cutover). account-service is
 * staged only on deployment envs that deploy the ERC-4337 stack. The relayer is not staged here — each
 * version runs its own relayer host (see steps/relayer.ts).
 */
export async function stageServices(
  state: DeploymentEnvState,
  opts: { force: boolean; resolver?: ResolverBroadcasterBlock },
): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded — run the deployment-env 01-contracts step first.');
  }
  const stageAccount = profileFor(state.deploymentEnv).deploysAccountAbstraction;
  const [
    resolverUri,
    launchTemplateId,
    eipAllocationId,
    l1RpcUrl,
    portalToken,
    resolverBn254Key,
    resolverNonceMasterKey,
    chainId,
    redisUrl,
    dbUrl,
    otelEndpoint,
  ] = await Promise.all([
    state.ecrResolverServiceUri(),
    state.svcHostLaunchTemplateId(),
    state.svcHostEipAllocationId(),
    state.l1RpcUrl(),
    state.token(),
    state.resolverBn254Key(),
    state.resolverNonceMasterKey(),
    state.chainId(),
    state.resolverRedisUrl(),
    state.resolverDbUrl(),
    state.getOtelCollectorEndpoint(),
  ]);
  const depositTokens = depositTokensFor(BigInt(chainId), EthAddress.fromString(portalToken));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DEPLOYMENT_ENV_NAME: state.deploymentEnv,
    FORCE: opts.force ? 'true' : 'false',
    STAGE_ACCOUNT: stageAccount ? 'true' : 'false',
    RESOLVER_SERVICE_URI: resolverUri,
    LAUNCH_TEMPLATE_ID: launchTemplateId,
    EIP_ALLOCATION_ID: eipAllocationId,
    // resolver watcher env (version-independent half). Its resolution state lives in the shared SQL store, which
    // the CCIP gateway fleet reads too — hence the store URL on both halves.
    OXIDE_RESOLVER_BN254_KEY: resolverBn254Key,
    OXIDE_RESOLVER_NONCE_MASTER_KEY: resolverNonceMasterKey,
    OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS: contracts.nameRegistry,
    OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS: contracts.sipaFactory,
    OXIDE_RESOLVER_ADDRESS: contracts.sipaResolver,
    OXIDE_RESOLVER_L1_RPC_URL: l1RpcUrl,
    OXIDE_RESOLVER_DEPOSIT_TOKENS: depositTokens.join(','),
    OXIDE_RESOLVER_REDIS_URL: redisUrl,
    OXIDE_RESOLVER_DB_URL: dbUrl,
  };
  if (stageAccount) {
    const [accountUri, domainOwnerKey, pimlicoApiKey, pimlicoSponsorshipPolicyId] = await Promise.all([
      state.ecrAccountServiceUri(),
      state.domainOwnerKey(),
      state.pimlicoApiKey(),
      state.pimlicoSponsorshipPolicyId(),
    ]);
    env.ACCOUNT_SERVICE_URI = accountUri;
    env.OXIDE_ACCOUNT_CHAIN_ID = chainId;
    env.OXIDE_ACCOUNT_L1_RPC_URL = l1RpcUrl;
    env.OXIDE_ACCOUNT_NAME_REGISTRY = contracts.nameRegistry;
    env.OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY = domainOwnerKey;
    env.OXIDE_ACCOUNT_FACTORY = contracts.accountFactory;
    if (pimlicoApiKey) {
      env.OXIDE_ACCOUNT_PIMLICO_API_KEY = pimlicoApiKey;
      if (pimlicoSponsorshipPolicyId) {
        env.OXIDE_ACCOUNT_PIMLICO_SPONSORSHIP_POLICY_ID = pimlicoSponsorshipPolicyId;
      }
    } else {
      const [paymasterSignerKey, bundlerKey] = await Promise.all([state.paymasterSignerKey(), state.bundlerKey()]);
      env.OXIDE_ACCOUNT_PAYMASTER = contracts.paymaster;
      env.OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY = paymasterSignerKey;
      env.OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY = bundlerKey;
    }
  }
  if (opts.resolver) {
    env.RESOLVER_START = 'true';
    env.OXIDE_RESOLVER_AZTEC_NODE_URL = opts.resolver.aztecNodeUrl;
    if (opts.resolver.aztecNodeApiKey) {
      env.OXIDE_RESOLVER_AZTEC_NODE_API_KEY = opts.resolver.aztecNodeApiKey;
    }
    env.OXIDE_RESOLVER_BROADCASTER_ADDRESS = opts.resolver.broadcasterAddress;
    env.OXIDE_RESOLVER_L2_ACCOUNT_SECRET = opts.resolver.l2AccountSecret;
    env.OXIDE_RESOLVER_L2_ACCOUNT_SALT = opts.resolver.l2AccountSalt;
    env.OXIDE_RESOLVER_OPERATION_EXECUTOR = opts.resolver.operationExecutor;
    if (opts.resolver.depositSubsidy) {
      env.OXIDE_RESOLVER_DEPOSIT_SUBSIDY = opts.resolver.depositSubsidy;
    }
    env.OXIDE_RESOLVER_DATA_DIR = opts.resolver.dataDir;
    if (otelEndpoint) {
      env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = otelEndpoint;
      env.OTEL_RESOURCE_ATTRIBUTES = `service.version=${opts.resolver.version}`;
    } else {
      console.error(`WARNING: no shared otel/collector-endpoint param — the resolver watcher will export no metrics.`);
    }
    env.OXIDE_HOST_LOG_GROUP = `/oxide/${state.deploymentEnv}/resolver-watcher`;
    env.OXIDE_HOST_LOG_STREAM = opts.resolver.version;
  }

  const result = spawnSync('bash', [path.join(DEPLOY_DIR, 'deployment-env-services-stage.sh')], {
    stdio: 'inherit',
    env,
  });
  if (result.status !== 0) {
    throw new Error(`deployment-env-services-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
}
