import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EnvState } from './env_state.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEPLOY_DIR = path.join(REPO_ROOT, 'deploy');

/**
 * The version-specific half that flips resolver-service from staged-disabled to running. The env
 * deploy stages without it (service disabled); the per-version cutover supplies it.
 */
export interface ResolverSipaBroadcasterBlock {
  aztecNodeUrl: string;
  sipaBroadcasterAddress: string;
  l2AccountSecret: string;
  l2AccountSalt: string;
  sponsoredFpcAddress: string;
  /** Version-scoped so each version's published-note state stays isolated across cutovers. */
  dataDir: string;
}

/**
 * Version-specific relayer runtime config. The relayer is staged disabled during
 * the env deploy and started once this block is available from a deployed version.
 */
export interface RelayerBlock {
  version: string;
  aztecNodeUrl: string;
  subsidyManager: string;
  /** Version-scoped so cursors and in-flight L1 tx state survive restarts without crossing versions. */
  statePath: string;
}

/**
 * Resolve the addresses + secrets `env-services-stage.sh` needs from the env state and run it. With
 * no `resolver` block resolver-service is staged disabled (the env deploy); with one it starts
 * against that version's SIPABroadcaster config (the per-version cutover). Relayer follows the same
 * pattern: image/unit staged disabled at env time, started when a version supplies its runtime block.
 */
export async function stageServices(
  state: EnvState,
  opts: { force: boolean; resolver?: ResolverSipaBroadcasterBlock; relayer?: RelayerBlock },
): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded — run the env 01-contracts step first.');
  }
  const [
    accountUri,
    resolverUri,
    relayerUri,
    launchTemplateId,
    eipAllocationId,
    chainId,
    l1RpcUrl,
    depositToken,
    domainOwnerKey,
    resolverCircuitKey,
    pimlicoApiKey,
    pimlicoSponsorshipPolicyId,
  ] = await Promise.all([
    state.ecrAccountServiceUri(),
    state.ecrResolverServiceUri(),
    state.ecrRelayerUri(),
    state.svcHostLaunchTemplateId(),
    state.svcHostEipAllocationId(),
    state.chainId(),
    state.l1RpcUrl(),
    state.token(),
    state.domainOwnerKey(),
    state.resolverCircuitKey(),
    state.pimlicoApiKey(),
    state.pimlicoSponsorshipPolicyId(),
  ]);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ENV_NAME: state.env,
    FORCE: opts.force ? 'true' : 'false',
    ACCOUNT_SERVICE_URI: accountUri,
    RESOLVER_SERVICE_URI: resolverUri,
    RELAYER_SERVICE_URI: relayerUri,
    LAUNCH_TEMPLATE_ID: launchTemplateId,
    EIP_ALLOCATION_ID: eipAllocationId,
    // account-service env (started at env time).
    OXIDE_ACCOUNT_CHAIN_ID: chainId,
    OXIDE_ACCOUNT_L1_RPC_URL: l1RpcUrl,
    OXIDE_ACCOUNT_REGISTRY: contracts.registry,
    OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY: domainOwnerKey,
    OXIDE_ACCOUNT_FACTORY: contracts.accountFactory,
    // resolver-service env (version-independent half).
    OXIDE_RESOLVER_PRIVATE_KEY: resolverCircuitKey,
    OXIDE_RESOLVER_REGISTRY_ADDRESS: contracts.registry,
    OXIDE_RESOLVER_L1_RPC_URL: l1RpcUrl,
    OXIDE_RESOLVER_DEPOSIT_TOKENS: depositToken,
  };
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
  if (opts.resolver) {
    env.RESOLVER_START = 'true';
    env.OXIDE_RESOLVER_AZTEC_NODE_URL = opts.resolver.aztecNodeUrl;
    env.OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS = opts.resolver.sipaBroadcasterAddress;
    env.OXIDE_RESOLVER_L2_ACCOUNT_SECRET = opts.resolver.l2AccountSecret;
    env.OXIDE_RESOLVER_L2_ACCOUNT_SALT = opts.resolver.l2AccountSalt;
    env.OXIDE_RESOLVER_SPONSORED_FPC_ADDRESS = opts.resolver.sponsoredFpcAddress;
    env.OXIDE_RESOLVER_DATA_DIR = opts.resolver.dataDir;
  }
  if (opts.relayer) {
    const [envRegistryUrl, relayerKey, proverNodeUrl] = await Promise.all([
      state.envRegistryUrl(),
      state.relayerKey(),
      state.proverNodeUrl(),
    ]);
    env.RELAYER_START = 'true';
    env.OXIDE_ENV_REGISTRY_URL = envRegistryUrl;
    env.OXIDE_VERSION = opts.relayer.version;
    env.L1_RPC_URL = l1RpcUrl;
    env.AZTEC_NODE_URL = opts.relayer.aztecNodeUrl;
    env.L1_PRIVATE_KEY = relayerKey;
    env.OXIDE_RELAYER_SUBSIDY_MANAGER = opts.relayer.subsidyManager;
    env.OXIDE_RELAYER_STATE_PATH = opts.relayer.statePath;
    if (proverNodeUrl) {
      env.OXIDE_RELAYER_PROVER_NODE_URL = proverNodeUrl;
    }
  }

  const result = spawnSync('bash', [path.join(DEPLOY_DIR, 'env-services-stage.sh')], { stdio: 'inherit', env });
  if (result.status !== 0) {
    throw new Error(`env-services-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
}
