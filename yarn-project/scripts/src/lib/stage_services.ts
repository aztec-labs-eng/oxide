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
 * The version-specific half that flips resolver-service from staged-disabled to running. The deployment env
 * deploy stages without it (service disabled); the per-version cutover supplies it.
 */
export interface ResolverSipaBroadcasterBlock {
  aztecNodeUrl: string;
  sipaBroadcasterAddress: string;
  l2AccountSecret: string;
  l2AccountSalt: string;
  /** Version-scoped so each version's published-note state stays isolated across cutovers. */
  dataDir: string;
  /**
   * `all` (default) runs the single-process service on local state; `watcher` runs only the deposit
   * watcher/broadcaster against the shared SQL store, with CCIP served by the elastic gateway fleet.
   */
  mode?: 'all' | 'watcher';
  /** Shared SQL store URL. Required in watcher mode. */
  dbUrl?: string;
}

/**
 * Resolve the addresses + secrets `deployment-env-services-stage.sh` needs from the deployment env state and
 * run it. With no `resolver` block resolver-service is staged disabled (the deployment env deploy); with one
 * it starts against that version's SIPABroadcaster config (the per-version cutover). account-service is
 * staged only on deployment envs that deploy the ERC-4337 stack. The relayer is not staged here — each
 * version runs its own relayer host (see steps/relayer.ts).
 */
export async function stageServices(
  state: DeploymentEnvState,
  opts: { force: boolean; resolver?: ResolverSipaBroadcasterBlock },
): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded — run the deployment-env 01-contracts step first.');
  }
  const stageAccount = profileFor(state.deploymentEnv).deploysAccountAbstraction;
  const [resolverUri, launchTemplateId, eipAllocationId, l1RpcUrl, portalToken, resolverCircuitKey, chainId, redisUrl] =
    await Promise.all([
      state.ecrResolverServiceUri(),
      state.svcHostLaunchTemplateId(),
      state.svcHostEipAllocationId(),
      state.l1RpcUrl(),
      state.token(),
      state.resolverCircuitKey(),
      state.chainId(),
      state.resolverRedisUrl(),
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
    // resolver-service env (version-independent half).
    OXIDE_RESOLVER_PRIVATE_KEY: resolverCircuitKey,
    OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS: contracts.accountRegistry,
    OXIDE_RESOLVER_L1_RPC_URL: l1RpcUrl,
    OXIDE_RESOLVER_DEPOSIT_TOKENS: depositTokens.join(','),
    OXIDE_RESOLVER_REDIS_URL: redisUrl,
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
    env.OXIDE_ACCOUNT_REGISTRY = contracts.accountRegistry;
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
  // The deployment env deploy stages the resolver disabled and carries no version-specific resolver block, but
  // the stage script still needs the resolver's posture: deployment envs whose bootstrap has provisioned the
  // elastic gateway stage the split watcher (shared SQL store), the rest the single-process service. The cutover
  // passes the posture explicitly through `opts.resolver` below.
  if (!opts.resolver) {
    const elastic = Boolean(await state.getResolverGatewayFunctionName());
    env.OXIDE_RESOLVER_MODE = elastic ? 'watcher' : 'all';
    if (elastic) {
      env.OXIDE_RESOLVER_DB_URL = await state.resolverDbUrl();
    }
  }
  if (opts.resolver) {
    env.RESOLVER_START = 'true';
    env.OXIDE_RESOLVER_AZTEC_NODE_URL = opts.resolver.aztecNodeUrl;
    env.OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS = opts.resolver.sipaBroadcasterAddress;
    env.OXIDE_RESOLVER_L2_ACCOUNT_SECRET = opts.resolver.l2AccountSecret;
    env.OXIDE_RESOLVER_L2_ACCOUNT_SALT = opts.resolver.l2AccountSalt;
    env.OXIDE_RESOLVER_DATA_DIR = opts.resolver.dataDir;
    if (opts.resolver.mode) {
      env.OXIDE_RESOLVER_MODE = opts.resolver.mode;
    }
    if (opts.resolver.dbUrl) {
      env.OXIDE_RESOLVER_DB_URL = opts.resolver.dbUrl;
    }
    if (opts.resolver.mode === 'watcher' && !opts.resolver.dbUrl) {
      throw new Error(
        'watcher mode requires a shared SQL store URL — run the infra bootstrap apply for this deployment env.',
      );
    }
  }

  const result = spawnSync('bash', [path.join(DEPLOY_DIR, 'deployment-env-services-stage.sh')], {
    stdio: 'inherit',
    env,
  });
  if (result.status !== 0) {
    throw new Error(`deployment-env-services-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
}
