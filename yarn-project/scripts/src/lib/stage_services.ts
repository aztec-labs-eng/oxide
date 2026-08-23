import { EthAddress } from '@aztec/foundation/eth-address';

import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { ResolverState, type StagedServices } from '@oxide/deploy-lib/resolver_state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { depositTokensFor } from '@oxide/l1-contracts';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEPLOY_DIR = path.join(REPO_ROOT, 'deploy');

/** The watcher's cache lives here, version-scoped so two versions' published-note state never mix. */
export function resolverDataDir(version: string): string {
  return `/var/lib/oxide-resolver-watcher/${version}`;
}

/**
 * The version-specific half that flips the resolver watcher from staged-disabled to running. The env
 * deploy stages without it (service disabled); the per-version cutover supplies it.
 */
export interface ResolverSipaBroadcasterBlock {
  aztecNodeUrl: string;
  sipaBroadcasterAddress: string;
  l2AccountSecret: string;
  l2AccountSalt: string;
  /** Version-scoped so each version's published-note state stays isolated across cutovers. */
  dataDir: string;
  /** Cutover version, stamped as service.version on metrics and as the CloudWatch log stream. */
  version: string;
}

/**
 * Read back the block a live version's watcher runs with, without provisioning anything. The cutover
 * builds the same block from an L2 account it may have to deploy first; an `apply` re-run must not,
 * so this fails rather than mints if the account the live version recorded has gone.
 */
export async function liveResolverBlock(
  env: ResolverState['env'],
  version: string,
): Promise<ResolverSipaBroadcasterBlock> {
  const versionState = VersionState.forEnv(env, version);
  const resolverState = ResolverState.forEnv(env);
  const [aztecNodeUrl, sipaBroadcasterAddress, account] = await Promise.all([
    resolverState.aztecNodeUrl(),
    resolverState.getSipaBroadcaster(),
    versionState.getL2AccountSecret('resolver'),
  ]);
  if (!sipaBroadcasterAddress || !account) {
    throw new Error(
      `'${version}' is recorded live but the env has no SIPABroadcaster, or it has no resolver L2 account — ` +
        `re-run \`oxide resolver cutover --version ${version}\`.`,
    );
  }
  return {
    aztecNodeUrl,
    sipaBroadcasterAddress,
    l2AccountSecret: account.secret,
    l2AccountSalt: account.salt,
    dataDir: resolverDataDir(version),
    version,
  };
}

/**
 * Resolve the addresses + secrets `install/service-host.sh` needs from the env state and run it
 * against the host and images the last apply recorded. With no `resolver` block the resolver watcher
 * is staged disabled; with one it starts against that version's SIPABroadcaster config. account-service
 * is staged only on envs that deploy the ERC-4337 stack, and `stageAccount: false` skips it on a
 * cutover, whose config it does not depend on. The relayer is not staged here — each version runs its
 * own relayer host (see steps/relayer.ts).
 */
export async function stageServices(
  state: ResolverState,
  staged: StagedServices,
  opts: { resolver?: ResolverSipaBroadcasterBlock; stageAccount?: boolean } = {},
): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded — run the env registry-contracts step first.');
  }
  const stageAccount = (opts.stageAccount ?? true) && profileFor(state.env).deploysAccountAbstraction;
  const [l1RpcUrl, portalToken, resolverCircuitKey, chainId, redisUrl, dbUrl, otelEndpoint] = await Promise.all([
    state.l1RpcUrl(),
    state.token(),
    state.resolverCircuitKey(),
    state.chainId(),
    state.resolverRedisUrl(),
    state.resolverDbUrl(),
    state.getOtelCollectorEndpoint(),
  ]);
  const depositTokens = depositTokensFor(BigInt(chainId), EthAddress.fromString(portalToken));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ENV_NAME: state.env,
    STAGE_ACCOUNT: stageAccount ? 'true' : 'false',
    INSTANCE_ID: staged.serviceHostInstanceId,
    RESOLVER_SERVICE_IMAGE: staged.resolverImage,
    // resolver watcher env (version-independent half). Its resolution state lives in the shared SQL store, which
    // the CCIP gateway fleet reads too — hence the store URL on both halves.
    OXIDE_RESOLVER_PRIVATE_KEY: resolverCircuitKey,
    OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS: contracts.accountRegistry,
    OXIDE_RESOLVER_L1_RPC_URL: l1RpcUrl,
    OXIDE_RESOLVER_DEPOSIT_TOKENS: depositTokens.join(','),
    OXIDE_RESOLVER_REDIS_URL: redisUrl,
    OXIDE_RESOLVER_DB_URL: dbUrl,
  };
  if (stageAccount) {
    const [pimlicoApiKey, pimlicoSponsorshipPolicyId] = await Promise.all([
      state.pimlicoApiKey(),
      state.pimlicoSponsorshipPolicyId(),
    ]);
    env.ACCOUNT_SERVICE_IMAGE = staged.accountImage;
    env.OXIDE_ACCOUNT_CHAIN_ID = chainId;
    env.OXIDE_ACCOUNT_L1_RPC_URL = l1RpcUrl;
    env.OXIDE_ACCOUNT_REGISTRY = contracts.accountRegistry;
    env.OXIDE_ACCOUNT_FACTORY = contracts.accountFactory;
    // The key on an env that holds its own domain owner, the deployed address otherwise — which leaves
    // account-service able to report the owner and unable to sign a claim for it.
    if (profileFor(state.env).domainOwner === 'generated') {
      env.OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY = await state.domainOwnerKey();
    } else {
      const owner = await state.getDomainOwner();
      if (!owner) {
        throw new Error('no domain owner recorded — run the env registry-contracts step first.');
      }
      env.OXIDE_ACCOUNT_DOMAIN_OWNER = owner;
    }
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
    env.OXIDE_RESOLVER_SIPA_BROADCASTER_ADDRESS = opts.resolver.sipaBroadcasterAddress;
    env.OXIDE_RESOLVER_L2_ACCOUNT_SECRET = opts.resolver.l2AccountSecret;
    env.OXIDE_RESOLVER_L2_ACCOUNT_SALT = opts.resolver.l2AccountSalt;
    env.OXIDE_RESOLVER_DATA_DIR = opts.resolver.dataDir;
    if (otelEndpoint) {
      env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = otelEndpoint;
      env.OTEL_RESOURCE_ATTRIBUTES = `service.version=${opts.resolver.version}`;
    } else {
      console.error(`WARNING: no shared otel/collector-endpoint param — the resolver watcher will export no metrics.`);
    }
    env.OXIDE_HOST_LOG_GROUP = `/oxide/${state.env}/resolver-watcher`;
    env.OXIDE_HOST_LOG_STREAM = opts.resolver.version;
  }

  const result = spawnSync('bash', [path.join(DEPLOY_DIR, 'install', 'service-host.sh')], {
    stdio: 'inherit',
    env,
  });
  if (result.status !== 0) {
    throw new Error(`install/service-host.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
}
