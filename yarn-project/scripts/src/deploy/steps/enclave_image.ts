import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import type { EnclaveImageOutputs } from '@oxide/deploy-lib/state.js';
import { VersionState, parseEnclaveImageOutputs } from '@oxide/deploy-lib/state.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/**
 * 00-enclave-image: build the version's enclave artifacts and record where they landed.
 *
 * `deploy/fleet-stage.sh` is the genuinely-shell half. This step resolves its inputs from SSM and
 * persists the result for 03-enclave-fleet to consume.
 *
 * Idempotent through fleet-stage.sh's tag reuse: a re-run at the same commit reuses the pushed
 * artifacts, a new commit rebuilds, and --force rebuilds under a fresh tag. Once the fleet is live
 * the record is pinned, and only --force restages it.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const STAGE_SCRIPT = path.join(REPO_ROOT, 'deploy', 'fleet-stage.sh');

export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');

  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v4).`,
    );
  }
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);

  // A live fleet pins the record it was staged from. Overwriting it here would make a later
  // 03-enclave-fleet --force point the fleet at an image the portal never registered. A live fleet
  // with no record (deployed before records existed) backfills one instead.
  if (!force && (await state.getFleet()) && (await state.hasEnclaveImage())) {
    console.log(`Fleet for '${version}' is live, so its enclave-image record stays pinned.`);
    console.log('Restage with --force.');
    return;
  }

  const [teeUri, proxyUri, routerUri, registrarUri, eifBucket] = await Promise.all([
    state.ecrTeeUri(),
    state.ecrProxyUri(),
    state.ecrRouterUri(),
    state.ecrRegistrarUri(),
    state.eifBucket(),
  ]);

  const stageEnv: NodeJS.ProcessEnv = {
    ...process.env,
    VERSION: version,
    DEPLOYMENT_ENV_NAME: deploymentEnv,
    TEE_URI: teeUri,
    PROXY_URI: proxyUri,
    ROUTER_URI: routerUri,
    REGISTRAR_URI: registrarUri,
    EIF_BUCKET: eifBucket,
    FORCE: force ? 'true' : 'false',
  };
  const result = spawnSync('bash', [STAGE_SCRIPT], { env: stageEnv, stdio: ['inherit', 'pipe', 'inherit'] });
  if (result.status !== 0) {
    throw new Error(`fleet-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  const staged = parseStageOutput(result.stdout.toString());

  const registeredPcr0 = await state.getPcr0();
  if (registeredPcr0 && registeredPcr0 !== staged.pcr0) {
    console.warn(
      `WARNING: staged pcr0 ${staged.pcr0} differs from the registered pcr0 ${registeredPcr0}. ` +
        '03-enclave-fleet will refuse this record unless the new PCR0 is registrable. ' +
        'On a renounced portal, restage at the registered commit or deploy a new version.',
    );
  }
  await state.setEnclaveImage(staged);
  console.log(`Enclave image staged for '${version}': pcr0=${staged.pcr0} tag=${staged.tag}`);
}

function parseStageOutput(stdout: string): EnclaveImageOutputs {
  const lines = stdout
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  try {
    return parseEnclaveImageOutputs(last);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new Error(`fleet-stage.sh emitted no JSON result line (got: ${last?.slice(0, 200)})`);
    }
    throw err;
  }
}

runAsScript(import.meta.url, run);
