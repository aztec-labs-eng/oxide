import { EthAddress } from '@aztec/aztec.js/addresses';

import { readBuildRecord } from '@oxide/deploy-lib/build_digest.js';
import { hydrateProcessEnvFor, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { protocolLedger } from '@oxide/deploy-lib/ledger.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { type FleetOutputs, ProtocolVersionState } from '@oxide/deploy-lib/state.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../../lib/entrypoint.js';
import { ENCLAVE_SOURCE_DATE_EPOCH } from '../build_images.js';
import type { StepOpts } from '../cli_args.js';
import { ensureImage } from '../ensure_image.js';
import { requireOutput, runTerraform } from '../terraform.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const STAGE_SCRIPT = path.join(REPO_ROOT, 'deploy', 'build', 'enclave-fleet.sh');

interface StageResult {
  pcr0: string;
  eifSha256: string;
  eifS3Key: string;
  bundleS3Key: string;
  tag: string;
  proxyImage: string;
  routerImage: string;
  registrarImage: string;
}

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');

  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const state = ProtocolVersionState.forEnv(env, version);

  if (!force && (await state.getFleet())) {
    console.log(`Fleet for '${version}' already staged: ${await state.getEnclaveUrl()}`);
    console.log('Re-stage with --force.');
    return;
  }

  const [portal, l2Token, aztecDeployment, chainId, teeUri, proxyUri, routerUri, registrarUri, shared] =
    await Promise.all([
      state.getPortal(),
      state.getL2Token(),
      state.getAztecDeployment(),
      state.chainId(),
      state.ecrTeeUri(),
      state.ecrProxyUri(),
      state.ecrRouterUri(),
      state.ecrRegistrarUri(),
      state.fleetShared(),
    ]);
  if (!portal || !l2Token || !aztecDeployment) {
    throw new Error(
      `enclave-fleet: missing portal/l2-token/aztec-deployment for '${version}' — run portal-contracts + l2-contracts.`,
    );
  }

  // ── Sidecar images: pushed from the build layer's artifacts, never built here ─
  const proxyImage = ensureImage({ name: 'tee-proxy', remoteUri: proxyUri, force });
  const routerImage = ensureImage({ name: 'tee-router', remoteUri: routerUri, force });
  const registrarImage = ensureImage({ name: 'tee-registrar', remoteUri: registrarUri, force });

  // ── Shell half: stamp + measure + push the portal-bound enclave ─────────────
  const stageEnv: NodeJS.ProcessEnv = {
    ...process.env,
    VERSION: version,
    ENV_NAME: env,
    PORTAL_ADDRESS: portal,
    L2_TOKEN_ADDRESS: l2Token,
    L1_CHAIN_ID: chainId,
    ROLLUP_VERSION: aztecDeployment.rollupVersion,
    TEE_URI: teeUri,
    PROXY_IMAGE: proxyImage,
    ROUTER_IMAGE: routerImage,
    REGISTRAR_IMAGE: registrarImage,
    BUILD_DIGEST: readBuildRecord(REPO_ROOT)!.digest,
    SOURCE_DATE_EPOCH: ENCLAVE_SOURCE_DATE_EPOCH,
    EIF_BUCKET: shared.eifBucket,
    FORCE: force ? 'true' : 'false',
  };
  const result = spawnSync('bash', [STAGE_SCRIPT], { env: stageEnv, stdio: ['inherit', 'pipe', 'inherit'] });
  if (result.status !== 0) {
    throw new Error(`build/enclave-fleet.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  const staged = parseStageOutput(result.stdout.toString());
  console.log(`Artifacts staged: pcr0=${staged.pcr0} tag=${staged.tag}`);

  await assertPcr0Registrable(env, version, state, staged.pcr0);

  // ── AWS half: converge the per-version resource graph ───────────────────────
  const profile = profileFor(env);
  const outputs = runTerraform({
    root: 'protocol',
    env,
    version,
    // prettier-ignore
    vars: {
      'env_name': env,
      'version_name': version,
      'instance_type': process.env.OXIDE_FLEET_INSTANCE_TYPE ?? profile.teeFleet.instanceType,
      'max_size': profile.teeFleet.maxSize,
      'min_capacity': profile.teeFleet.minCapacity,
      'router_count': profile.teeFleet.routerCount,
      'drain_grace_seconds': profile.teeFleet.drainGraceSeconds,
      'deregister_settle_seconds': profile.teeFleet.deregisterSettleSeconds,
      'fee_juice_low_threshold': profile.teeFleet.feeJuiceLowThreshold,
      'eif_s3_key': staged.eifS3Key,
      'eif_sha256': staged.eifSha256,
      'bundle_s3_key': staged.bundleS3Key,
      'proxy_image': staged.proxyImage,
      'router_image': staged.routerImage,
      'registrar_image': staged.registrarImage,
    },
  });

  const enclaveUrl = requireOutput<string>(outputs, 'enclave_url', 'protocol');
  const fleet = requireOutput<Omit<FleetOutputs, 'tag'>>(outputs, 'fleet', 'protocol');
  console.log(`Fleet converged: asg=${fleet.asgName} (capacity 0 until fleet-launch approves the PCR0)`);

  await state.setPcr0(staged.pcr0);
  await state.setEnclaveUrl(enclaveUrl);
  await state.setFleet({ ...fleet, tag: staged.tag });
  console.log(`Fleet staged for '${version}'. Enclave URL: ${enclaveUrl}`);
}

async function assertPcr0Registrable(
  env: Parameters<typeof hydrateProcessEnvFor>[0],
  version: string,
  state: ProtocolVersionState,
  pcr0: string,
): Promise<void> {
  if ((await state.getPcr0()) === pcr0) {
    return;
  }
  await hydrateProcessEnvFor(env, version);
  const { l1Client, portal } = await setupContext({ l1: true, portal: true });
  if (await portal.isPcr0Approved(hashPcr0(Buffer.from(pcr0.replace(/^0x/, ''), 'hex')))) {
    return;
  }
  const owner = await portal.getOwner();
  if (owner.equals(EthAddress.fromString(l1Client.account.address))) {
    return;
  }
  throw new Error(
    `enclave image changed (pcr0 ${pcr0}) but portal ${process.env.PORTAL_ADDRESS} has renounced ownership ` +
      `(owner=${owner}), so this PCR0 can never be allow-listed. Deploy a new version instead:\n` +
      `  oxide protocol seed --env ${env} --version <next> …  &&  oxide protocol deploy --env ${env} --version <next>\n` +
      `Nothing was changed; '${version}' still runs its registered image.`,
  );
}

function parseStageOutput(stdout: string): StageResult {
  const lines = stdout
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  let parsed: Partial<StageResult>;
  try {
    parsed = JSON.parse(last) as Partial<StageResult>;
  } catch {
    throw new Error(`build/enclave-fleet.sh emitted no JSON result line (got: ${last?.slice(0, 200)})`);
  }
  for (const key of [
    'pcr0',
    'eifSha256',
    'eifS3Key',
    'bundleS3Key',
    'tag',
    'proxyImage',
    'routerImage',
    'registrarImage',
  ] as const) {
    if (!parsed[key]) {
      throw new Error(`build/enclave-fleet.sh result missing '${key}'`);
    }
  }
  return parsed as StageResult;
}

export function preconditions(opts: StepOpts): Precondition[] {
  const state = ProtocolVersionState.forEnv(opts.env, opts.version!);
  return [
    {
      name: 'l1-l2-tuple-recorded',
      producedBy: 'protocol:l2-contracts',
      check: async () => {
        const [portal, l2Token, aztecDeployment] = await Promise.all([
          state.getPortal(),
          state.getL2Token(),
          state.getAztecDeployment(),
        ]);
        const missing = [
          portal ? '' : 'portal',
          l2Token ? '' : 'l2-token',
          aztecDeployment ? '' : 'aztec-deployment',
        ].filter(Boolean);
        return missing.length === 0
          ? undefined
          : `missing ${missing.join(', ')} — run portal-contracts + l2-contracts.`;
      },
    },
    {
      name: 'l2-token-binds-this-portal',
      producedBy: 'protocol:l2-contracts',
      check: async () => {
        const [portal, bound] = await Promise.all([
          state.getPortal(),
          protocolLedger(state).outputs('deploy-l2-token'),
        ]);
        if (!portal || !bound) {
          return undefined;
        }
        return (bound.portal as string) === portal
          ? undefined
          : `the recorded L2 token binds portal ${bound.portal as string}, not ${portal} — re-run l2-contracts.`;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
