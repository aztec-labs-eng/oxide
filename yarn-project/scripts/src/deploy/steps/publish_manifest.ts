import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import type { ResolverLayerConfig } from '@oxide/deploy-lib/resolver_layer_config.js';
import { ResolverState, ccipGatewayUrl } from '@oxide/deploy-lib/resolver_state.js';

import { runAsScript } from '../../lib/entrypoint.js';
import { type DeploymentEntry, type SharedConfig, ZERO_ADDRESS, publishEnvManifest } from '../../lib/env_manifest.js';
import type { StepOpts } from '../cli_args.js';
import { mintOrCheckClaimFpc, sharedClaimFpc } from '../claim_fpc_env.js';

/**
 * The publishers of `<env>.json`.
 *
 * A unit that can read the whole `shared` block re-renders it — the contracts unit and the per-version
 * deploy both do, so neither can drop the other's keys. The resolver unit owns two of the sixteen
 * keys and publishes only those: it is a deployable in its own right and must not need read access to
 * oxide's protocol SSM to announce its own endpoints. {@link publishResolverEndpoints} is that publish.
 */

/** The keys the resolver owns. Empty until the gateway, the account service and the broadcaster exist. */
export interface ResolverEndpoints {
  resolverGatewayUrl: string;
  accountServiceUrl: string;
  /** Published here rather than in a version entry: one broadcaster serves every version on a rollup. */
  sipaBroadcaster: string;
}

/** Read the resolver's endpoints from its own scope. The gateway's base URL becomes the EIP-3668
 *  template the AccountRegistry hands back, which is the form the manifest publishes. */
export async function readResolverEndpoints(state: ResolverState): Promise<ResolverEndpoints> {
  const [resolverBase, accountUrl, sipaBroadcaster] = await Promise.all([
    state.getResolverServiceUrl(),
    state.accountServiceUrl(),
    state.getSipaBroadcaster(),
  ]);
  return {
    resolverGatewayUrl: resolverBase ? ccipGatewayUrl(resolverBase) : '',
    accountServiceUrl: accountUrl ?? '',
    sipaBroadcaster: sipaBroadcaster ?? '',
  };
}

/**
 * Assemble the whole published `shared` block: env contracts, shared L1 handles (chain id, token,
 * certManager, nitroValidator), the ENS name and the app endpoints. Linked-lib addresses fall back to
 * the zero address on envs deployed before they were captured; ENS/URL fields are empty until provisioned.
 */
export async function buildSharedConfig(state: ResolverState): Promise<SharedConfig> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded — run the env contracts step first.');
  }
  const [chainId, token, certManager, nitroValidator, ensDomain, ensNode, endpoints, claimFpc] = await Promise.all([
    state.chainId(),
    state.token(),
    state.certManager(),
    state.nitroValidator(),
    state.getEnsDomain(),
    state.getEnsNode(),
    readResolverEndpoints(state),
    state.getClaimFpc(),
  ]);
  return {
    chainId,
    accountRegistry: contracts.accountRegistry,
    paymaster: contracts.paymaster,
    accountFactory: contracts.accountFactory,
    resolverProofVerifier: contracts.resolverProofVerifier,
    depositFeeStore: contracts.depositFeeStore,
    entryPoint: contracts.entryPoint,
    sipaFactory: contracts.sipaFactory ?? ZERO_ADDRESS,
    zkTranscriptLib: contracts.zkTranscriptLib ?? ZERO_ADDRESS,
    token,
    certManager,
    nitroValidator,
    ensDomain: ensDomain ?? '',
    ensNode: ensNode ?? '',
    ...endpoints,
    // Every version publish re-renders the whole block, so reading the record here is what stops the
    // first version deploy dropping `claimFpc` from the manifest.
    ...(claimFpc ? { claimFpc: sharedClaimFpc(claimFpc) } : {}),
  };
}

interface TargetOverrides {
  key?: string;
  bucket?: string;
  distributionId?: string;
}

/** Where a publish writes: an explicit override wins, otherwise the handles oxide publishes. The
 *  override is what lets a publisher run without read access to oxide's SSM. */
async function resolveTarget(
  state: ResolverState,
  overrides: TargetOverrides,
): Promise<{ key: string; bucket: string; distributionId: string }> {
  const [bucket, distributionId] = await Promise.all([
    overrides.bucket ?? state.envManifestBucket(),
    overrides.distributionId ?? state.envManifestCloudfrontId(),
  ]);
  return { key: overrides.key ?? state.config.manifest.key, bucket, distributionId };
}

/**
 * Render and upload the whole document. `entry` is present only on a per-version publish. For a
 * publisher that owns only part of `shared`, use {@link publishResolverEndpoints}.
 */
export async function publishManifest(
  opts: TargetOverrides & {
    env: Env;
    entry?: DeploymentEntry;
    config?: ResolverLayerConfig;
  },
): Promise<void> {
  const state = ResolverState.forEnv(opts.env, { config: opts.config });
  const [{ key, bucket, distributionId }, shared] = await Promise.all([
    resolveTarget(state, opts),
    buildSharedConfig(state),
  ]);

  await publishEnvManifest({
    bucket,
    distributionId,
    key,
    region: state.config.region,
    label: opts.entry?.version ?? 'shared',
    shared,
    entry: opts.entry,
  });

  const what = opts.entry ? `shared + versions.${opts.entry.version}.current` : 'shared block';
  console.log(`\nPublished ${what} to s3://${bucket}/${key}.`);
}

/**
 * The resolver's publish: the keys it owns and nothing else. Every other key in `shared` is carried
 * through as published, so this runs without reading a single protocol handle.
 */
export async function publishResolverEndpoints(
  opts: TargetOverrides & { env: Env; config?: ResolverLayerConfig },
): Promise<void> {
  const state = ResolverState.forEnv(opts.env, { config: opts.config });
  const [{ key, bucket, distributionId }, endpoints] = await Promise.all([
    resolveTarget(state, opts),
    readResolverEndpoints(state),
  ]);

  await publishEnvManifest({
    bucket,
    distributionId,
    key,
    region: state.config.region,
    label: 'app-endpoints',
    sharedPatch: endpoints,
  });

  console.log(`\nPublished the app endpoints to s3://${bucket}/${key}:`);
  console.log(`  resolverGatewayUrl = ${endpoints.resolverGatewayUrl || '(unprovisioned)'}`);
  console.log(`  accountServiceUrl  = ${endpoints.accountServiceUrl || '(unprovisioned)'}`);
  console.log(`  sipaBroadcaster    = ${endpoints.sipaBroadcaster || '(unprovisioned)'}`);
}

/**
 * The contracts unit's publish step: settle the ClaimFPC block, then refresh `shared` and leave every
 * version entry as it stands. The mint lives here because every constant it fingerprints is settled
 * exactly when this runs, and because refusing before the publish is what keeps a stranded beneficiary
 * out of the manifest.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  await mintOrCheckClaimFpc(ResolverState.forEnv(env), process.argv.includes('--rotate-claim-fpc'));
  await publishManifest({ env, key: parseStringFlag(process.argv, 'key') });
}

runAsScript(import.meta.url, run);
