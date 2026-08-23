import { EthAddress } from '@aztec/aztec.js/addresses';

import { hydrateProcessEnvFor, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { versionLedger } from '@oxide/deploy-lib/ledger.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { type FleetOutputs, VersionState } from '@oxide/deploy-lib/state.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';
import { requireOutput, runTerraform } from '../terraform.js';

/**
 * enclave-fleet: build the version's artifacts locally, then stand up its (empty) fleet.
 *
 * Three halves, in order. `deploy/build/enclave-fleet.sh` builds: docker images, the nitro-cli EIF assembly
 * and its local PCR0 measurement, the ECR/S3 pushes. `infra/oxide/version` then converges the AWS resource
 * graph from those artifacts. This module owns the version state either side of them.
 *
 * The fleet is created at capacity 0 — fleet-launch approves the locally-measured PCR0 and only then
 * raises the minimum, so no enclave ever boots before its image is allow-listed.
 *
 * Idempotent on the `fleet` version param: re-running is a no-op unless --force (which rebuilds the
 * artifacts under a fresh tag and reconverges every resource).
 */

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
  const state = VersionState.forEnv(env, version);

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

  // ── Shell half: build + measure + push ──────────────────────────────────────
  const stageEnv: NodeJS.ProcessEnv = {
    ...process.env,
    VERSION: version,
    ENV_NAME: env,
    PORTAL_ADDRESS: portal,
    L2_TOKEN_ADDRESS: l2Token,
    L1_CHAIN_ID: chainId,
    ROLLUP_VERSION: aztecDeployment.rollupVersion,
    TEE_URI: teeUri,
    PROXY_URI: proxyUri,
    ROUTER_URI: routerUri,
    REGISTRAR_URI: registrarUri,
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
  //
  // The env profile is the single source of truth for fleet sizing, so it is passed in
  // rather than restated in the root's variables — a Terraform default would be a second copy that
  // drifts. Everything else the root needs (subnets, roles, the baked AMI, the cluster, the alarms
  // topic) it reads from the shared SSM handles itself.
  const profile = profileFor(env);
  const outputs = runTerraform({
    root: 'version',
    env,
    version,
    vars: {
      env_name: env,
      version_name: version,
      instance_type: process.env.OXIDE_FLEET_INSTANCE_TYPE ?? profile.teeFleet.instanceType,
      max_size: profile.teeFleet.maxSize,
      min_capacity: profile.teeFleet.minCapacity,
      router_count: profile.teeFleet.routerCount,
      drain_grace_seconds: profile.teeFleet.drainGraceSeconds,
      deregister_settle_seconds: profile.teeFleet.deregisterSettleSeconds,
      fee_juice_low_threshold: profile.teeFleet.feeJuiceLowThreshold,
      eif_s3_key: staged.eifS3Key,
      eif_sha256: staged.eifSha256,
      bundle_s3_key: staged.bundleS3Key,
      proxy_image: staged.proxyImage,
      router_image: staged.routerImage,
      registrar_image: staged.registrarImage,
    },
  });

  const enclaveUrl = requireOutput<string>(outputs, 'enclave_url', 'version');
  const fleet = requireOutput<Omit<FleetOutputs, 'tag'>>(outputs, 'fleet', 'version');
  console.log(`Fleet converged: asg=${fleet.asgName} (capacity 0 until fleet-launch approves the PCR0)`);

  await state.setPcr0(staged.pcr0);
  await state.setEnclaveUrl(enclaveUrl);
  // `tag` is an artifact fact, not an AWS resource, so it is merged in here rather than echoed
  // through the root.
  await state.setFleet({ ...fleet, tag: staged.tag });
  console.log(`Fleet staged for '${version}'. Enclave URL: ${enclaveUrl}`);
}

/**
 * Refuse to point a live version at an enclave image its portal can never accept.
 *
 * A portal renounces ownership at fleet-launch, freezing its allow-listed PCR0 set for good, so an
 * enclave change needs a new version (new portal). Without this gate the step would happily rewrite
 * the launch template and the version's expected PCR0: running instances keep serving, but every
 * replacement boots the unapprovable image and churns — a fleet that looks healthy right up until a
 * host dies. Checked before anything is mutated; the rebuilt artifacts are immutable and harmless.
 */
async function assertPcr0Registrable(
  env: Parameters<typeof hydrateProcessEnvFor>[0],
  version: string,
  state: VersionState,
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
      `  oxide version seed --env ${env} --version <next> …  &&  oxide version deploy --env ${env} --version <next>\n` +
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

/** The L1/L2 tuple this stages against. All of it comes from earlier steps, so preflight only checks it when
 *  those steps are not in the same run. */
export function preconditions(opts: StepOpts): Precondition[] {
  const state = VersionState.forEnv(opts.env, opts.version!);
  return [
    {
      name: 'l1-l2-tuple-recorded',
      producedBy: 'l2-contracts',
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
      // Presence is not agreement: a redeployed portal leaves the recorded token bound to its predecessor,
      // and the fleet would be staged against a portal that was never initialized with it.
      name: 'l2-token-binds-this-portal',
      producedBy: 'l2-contracts',
      check: async () => {
        const [portal, bound] = await Promise.all([state.getPortal(), versionLedger(state).outputs('deploy-l2-token')]);
        if (!portal || !bound) {
          return undefined; // l1-l2-tuple-recorded already reports a missing tuple.
        }
        return (bound.portal as string) === portal
          ? undefined
          : `the recorded L2 token binds portal ${bound.portal as string}, not ${portal} — re-run l2-contracts.`;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
