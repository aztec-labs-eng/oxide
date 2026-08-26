import { buildStaleness, readBuildRecord } from '@oxide/deploy-lib/build_digest.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { environmentFor } from '@oxide/deploy-lib/environment_config.js';
import type { ResolverLayerConfig } from '@oxide/deploy-lib/resolver_layer_config.js';
import { ResolverState, ccipGatewayUrl } from '@oxide/deploy-lib/resolver_state.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../../lib/entrypoint.js';
import {
  type DeploymentDocument,
  MANIFEST_SCHEMA_VERSION,
  type ReleaseDocument,
  ZERO_ADDRESS,
  deploymentIdFor,
  publishManifestDocuments,
  releaseNetworkForTier,
  retirePublishedRelease,
  versionIdForVersion,
} from '../../lib/env_manifest.js';
import { readReleaseArtifacts } from '../../lib/release_artifacts.js';
import { sharedClaimFpc } from '../claim_fpc_env.js';
import type { StepOpts } from '../cli_args.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

interface TargetOverrides {
  environmentKey?: string;
  bucket?: string;
  distributionId?: string;
  kmsKeyId?: string;
  publicEnvironmentUrl?: string;
  config?: ResolverLayerConfig;
}

interface PendingDeployment {
  deploymentId: string;
  deployedAt: string;
  versionId: string;
  buildDigest: string;
}

function required(value: string | undefined, name: string): string {
  if (!value) {
    throw new Error(`cannot publish deployment: '${name}' is missing`);
  }
  return value;
}

function networkForChain(chainId: string): string {
  return (
    ({ '1': 'mainnet', '11155111': 'sepolia', '31337': 'anvil' } as Record<string, string>)[chainId] ??
    `chain-${chainId}`
  );
}

async function pendingDeployment(
  state: ProtocolVersionState,
  versionId: string,
  buildDigest: string,
): Promise<PendingDeployment> {
  const raw = await state.getParam('pending-manifest-deployment');
  if (raw) {
    let pending: PendingDeployment;
    try {
      pending = JSON.parse(raw) as PendingDeployment;
    } catch {
      throw new Error(
        `${state.versionParam('pending-manifest-deployment')} is not valid JSON; remove it deliberately.`,
      );
    }
    if (pending.versionId !== versionId || pending.buildDigest !== buildDigest) {
      throw new Error(
        `pending manifest deployment ${pending.deploymentId} belongs to ${pending.versionId}/${pending.buildDigest}, ` +
          `not ${versionId}/${buildDigest}. Resolve that interrupted publication before deploying another build.`,
      );
    }
    return pending;
  }
  const deployedAt = new Date().toISOString();
  const pending = {
    deploymentId: deploymentIdFor(versionId, deployedAt),
    deployedAt,
    versionId,
    buildDigest,
  };
  await state.putParam('pending-manifest-deployment', JSON.stringify(pending));
  return pending;
}

async function targetFor(state: ResolverState, overrides: TargetOverrides) {
  const [bucket, distributionId, kmsKeyId, publicEnvironmentUrl] = await Promise.all([
    overrides.bucket ?? state.envManifestBucket(),
    overrides.distributionId ?? state.envManifestCloudfrontId(),
    overrides.kmsKeyId ?? state.kmsKeyArn(),
    overrides.publicEnvironmentUrl ?? state.envManifestUrl(),
  ]);
  return {
    bucket,
    distributionId,
    kmsKeyId,
    publicEnvironmentUrl,
    environmentKey: overrides.environmentKey ?? state.config.manifest.key,
    region: state.config.region,
  };
}

export async function buildManifestDocuments(opts: {
  env: Env;
  version: string;
  deployedAt: string;
  config?: ResolverLayerConfig;
}): Promise<{ release: ReleaseDocument; deployment: DeploymentDocument }> {
  const versionState = ProtocolVersionState.forEnv(opts.env, opts.version);
  const resolverState = ResolverState.forEnv(opts.env, { config: opts.config });
  const build = readBuildRecord(REPO_ROOT);
  if (!build) {
    throw new Error('no recorded build — run `oxide build` before publishing a deployment');
  }

  const [
    tuple,
    fleet,
    aztecDeployment,
    chainId,
    token,
    certManager,
    nitroValidator,
    resolverContracts,
    ensDomain,
    ensNode,
    resolverBaseUrl,
    accountServiceUrl,
    sipaBroadcaster,
    claimFpc,
  ] = await Promise.all([
    versionState.readDeployment(),
    versionState.getFleet(),
    versionState.getAztecDeployment(),
    resolverState.chainId(),
    resolverState.token(),
    resolverState.certManager(),
    resolverState.nitroValidator(),
    resolverState.getContracts(),
    resolverState.getEnsDomain(),
    resolverState.getEnsNode(),
    resolverState.getResolverServiceUrl(),
    resolverState.accountServiceUrl(),
    resolverState.getSipaBroadcaster(),
    resolverState.getClaimFpc(),
  ]);
  if (!resolverContracts) {
    throw new Error('cannot publish deployment: resolver contracts are missing');
  }
  const versionId = versionIdForVersion(opts.version);
  const releaseNetwork = releaseNetworkForTier(environmentFor(opts.env).tier);
  const artifacts = await readReleaseArtifacts(REPO_ROOT, chainId);
  const release: ReleaseDocument = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    versionId,
    network: releaseNetwork,
    createdAt: opts.deployedAt,
    gitSha: build.commit,
    artifacts,
  };
  const operationExecutor = required(tuple.operationExecutor, 'operationExecutor');
  const firstProverProofSubmitter = required(tuple.firstProverProofSubmitter, 'firstProverProofSubmitter');
  const fpcFunder = required(tuple.fpcFunder, 'fpcFunder');
  const fpcBeneficiary = required(tuple.fpcBeneficiary, 'fpcBeneficiary');

  return {
    release,
    deployment: {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      versionId,
      chainId,
      network: networkForChain(chainId),
      deployedAt: opts.deployedAt,
      gitSha: build.commit,
      buildDigest: build.digest,
      registry: required(aztecDeployment?.registry, 'registry'),
      rollupVersion: required(aztecDeployment?.rollupVersion, 'rollupVersion'),
      token,
      certManager,
      nitroValidator,
      resolver: {
        ensDomain: ensDomain ?? '',
        ensNode: ensNode ?? '',
        accountRegistry: resolverContracts.accountRegistry,
        paymaster: resolverContracts.paymaster,
        accountFactory: resolverContracts.accountFactory,
        resolverProofVerifier: resolverContracts.resolverProofVerifier,
        depositFeeStore: resolverContracts.depositFeeStore,
        entryPoint: resolverContracts.entryPoint,
        sipaFactory: resolverContracts.sipaFactory ?? ZERO_ADDRESS,
        zkTranscriptLib: resolverContracts.zkTranscriptLib ?? ZERO_ADDRESS,
        sipaBroadcaster: required(sipaBroadcaster, 'resolver.sipaBroadcaster'),
        claimFpc: sharedClaimFpc(requiredClaimFpc(claimFpc)),
        gatewayUrl: ccipGatewayUrl(required(resolverBaseUrl, 'resolver.gatewayUrl')),
        accountServiceUrl: required(accountServiceUrl, 'resolver.accountServiceUrl'),
      },
      l1Contracts: {
        portal: tuple.portal,
        pool: tuple.pool,
        depositSubsidyManager: tuple.depositSubsidyManager,
        withdrawalSubsidyManager: tuple.withdrawalSubsidyManager,
        operationExecutor,
        firstProverProofSubmitter,
        fpcFunder,
        fpcBeneficiary,
        refundVerifiers: {
          frozenNotes: tuple.frozenNotesRefundVerifier,
          frozenDeposit: tuple.frozenDepositRefundVerifier,
          unprocessedDeposit: tuple.unprocessedDepositRefundVerifier,
        },
      },
      l2Contracts: { oxideToken: tuple.l2Token },
      tee: {
        pcr0: tuple.pcr0,
        eifSha256: required(fleet?.eifSha256, 'tee.eifSha256'),
        rpcUrl: tuple.enclaveUrl,
      },
      relayer: { address: required(tuple.relayerAddress, 'relayer.address') },
    },
  };
}

function requiredClaimFpc<T>(value: T | undefined): T {
  if (!value) {
    throw new Error('cannot publish deployment: resolver.claimFpc is missing; run `oxide resolver contracts`');
  }
  return value;
}

export async function publishDeployment(
  opts: TargetOverrides & { env: Env; version: string },
): Promise<{ deploymentId: string; versionId: string }> {
  const stale = buildStaleness(REPO_ROOT);
  if (stale) {
    throw new Error(stale);
  }
  const versionState = ProtocolVersionState.forEnv(opts.env, opts.version);
  const resolverState = ResolverState.forEnv(opts.env, { config: opts.config });
  const build = readBuildRecord(REPO_ROOT);
  if (!build) {
    throw new Error('no recorded build — run `oxide build` before publishing a deployment');
  }
  const versionId = versionIdForVersion(opts.version);
  const pending = await pendingDeployment(versionState, versionId, build.digest);
  const [{ release, deployment }, target] = await Promise.all([
    buildManifestDocuments({
      env: opts.env,
      version: opts.version,
      deployedAt: pending.deployedAt,
      config: opts.config,
    }),
    targetFor(resolverState, opts),
  ]);
  const environment = environmentFor(opts.env);
  const result = await publishManifestDocuments({
    ...target,
    environmentId: opts.env,
    displayName: `Oxide ${opts.env}`,
    tier: environment.tier,
    deploymentId: pending.deploymentId,
    release,
    deployment,
  });
  await versionState.putParam('published-manifest-deployment', pending.deploymentId);
  await versionState.deleteParam('pending-manifest-deployment');
  console.log(
    `Published ${pending.deploymentId}: release=${result.releaseCreated ? 'created' : 'reused'} ` +
      `deployment=${result.deploymentCreated ? 'created' : 'verified'} ` +
      `environment=${result.environmentChanged ? 'advanced' : 'already-current'} ` +
      `latest=${result.latestChanged ? 'updated' : 'already-current'}`,
  );
  return { deploymentId: pending.deploymentId, versionId };
}

export async function retireVersionPublication(
  opts: TargetOverrides & { env: Env; version: string },
): Promise<boolean> {
  const state = ResolverState.forEnv(opts.env, { config: opts.config });
  const target = await targetFor(state, opts);
  const environment = environmentFor(opts.env);
  const versionId = versionIdForVersion(opts.version);
  const changed = await retirePublishedRelease({
    ...target,
    environmentId: opts.env,
    displayName: `Oxide ${opts.env}`,
    tier: environment.tier,
    versionId,
  });
  console.log(
    changed
      ? `Retired current.${versionId}; its deployment remains in history.`
      : `${versionId} has no current deployment; manifest retirement is already complete.`,
  );
  return changed;
}

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  if (!version) {
    throw new Error('--version is required');
  }
  await publishDeployment({
    env,
    version,
    environmentKey: parseStringFlag(process.argv, 'key'),
    bucket: parseStringFlag(process.argv, 'bucket'),
    distributionId: parseStringFlag(process.argv, 'cloudfront-distribution-id'),
  });
}

runAsScript(import.meta.url, run);
