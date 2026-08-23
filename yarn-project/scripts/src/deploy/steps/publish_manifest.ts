import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import type { ResolverLayerConfig } from '@oxide/deploy-lib/resolver_layer_config.js';
import { ResolverState, ccipGatewayUrl } from '@oxide/deploy-lib/resolver_state.js';

import { runAsScript } from '../../lib/entrypoint.js';
import { type DeploymentEntry, type SharedConfig, ZERO_ADDRESS, publishEnvManifest } from '../../lib/env_manifest.js';
import { mintOrCheckClaimFpc, sharedClaimFpc } from '../claim_fpc_env.js';
import type { StepOpts } from '../cli_args.js';

export interface ResolverEndpoints {
  resolverGatewayUrl: string;
  accountServiceUrl: string;
  sipaBroadcaster: string;
}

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
    ...(claimFpc ? { claimFpc: sharedClaimFpc(claimFpc) } : {}),
  };
}

interface TargetOverrides {
  key?: string;
  bucket?: string;
  distributionId?: string;
}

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

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  await mintOrCheckClaimFpc(ResolverState.forEnv(env), process.argv.includes('--rotate-claim-fpc'));
  await publishManifest({ env, key: parseStringFlag(process.argv, 'key') });
}

runAsScript(import.meta.url, run);
