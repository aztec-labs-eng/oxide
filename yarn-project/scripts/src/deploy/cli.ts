import { parseDeploymentEnvFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import type { DeploymentEnv } from '@oxide/deploy-lib/state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../lib/entrypoint.js';
import { run as smoke } from '../post_deploy/smoke.js';
import { type DeployArgs, type Step, parseDeployArgs, selectSteps } from './cli_args.js';
import { run as deployL2Token } from './deploy_l2_token.js';
import { run as ensureL2Account } from './ensure_l2_account.js';
import { CAST, FORGE } from './foundry.js';
import { accountGuard, requireTools } from './guards.js';
import { importDeploymentEnv } from './import_deployment_env.js';
import { run as registerEnclave } from './register_enclave.js';
import { seed } from './seed.js';
import { run as enclaveFleetStep } from './steps/enclave_fleet.js';
import { run as enclaveImageStep } from './steps/enclave_image.js';
import { run as fundSubsidies } from './steps/fund_subsidies.js';
import { run as l1Step } from './steps/l1.js';
import { run as relayerStep } from './steps/relayer.js';
import { run as resolverCutover } from './steps/resolver_cutover.js';
import { teardown } from './teardown.js';
import { run as updateDeploymentEnvManifest } from './update_deployment_env_manifest.js';

/**
 * The per-version deploy orchestrator. Owns the step sequence, the idempotency checks, and the
 * seed/teardown subcommands. The TS steps run in-process through the typed `VersionState`; the
 * genuinely-shell steps (build, forge broadcast, enclave/service host staging) are spawned from
 * `deploy/`. This script is invoked by the thin `deploy/deploy` entrypoint.
 *
 *   deploy/deploy --deployment-env <name> --version v4 [--from <step>] [--to <step>] [--only <step>] [--plan]
 *     [--force] [--yes]
 *   deploy/deploy --deployment-env <name> --version <label> --only 05-manifest [--plan]
 *     [--patch-endpoints] | [--remove <portal>]   (manifest maintenance modes)
 *   deploy/deploy seed --deployment-env <name> --version v4 --aztec-node-url <url> [--rollup-version N]
 *     [--fee-juice-amount <base-units>] [--relayer-key 0x…]
 *     [--claim-fpc-class-id 0x… --claim-fpc-password-hash 0x… --claim-fpc-salt 0x…] [--swap-escrow-factory 0x…]
 *     (no relayer key on deployment envs that run none; 01-l1 derives the FPC beneficiary from the ClaimFPC inputs;
 *     the SwapEscrowFactory comes from script/DeploySwapOnWithdraw.s.sol and 05-manifest publishes it)
 *   deploy/deploy import --deployment-env <name> --version v4 --from-deployment-env <name> [--from-profile <p>]
 *     [--plan] [--force]
 *   deploy/deploy teardown --deployment-env <name> --version v4 [--complete] [--yes]
 *
 * Step sequence and relayer behavior follow the deployment env profile (lib/deployment_env_profile.ts).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEPLOY_DIR = path.join(REPO_ROOT, 'deploy');

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

/** Spawn one of the genuinely-shell steps, inheriting stdio + the bridged credentials env. */
function runShellStep(script: string, args: readonly string[]): void {
  const scriptPath = path.join(DEPLOY_DIR, script);
  const result = spawnSync('bash', [scriptPath, ...args], { stdio: 'inherit', env: process.env });
  if (result.status !== 0) {
    throw new Error(`${script} ${args.join(' ')} failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
}

async function runStep(step: Step, a: DeployArgs, deploymentEnv: DeploymentEnv): Promise<void> {
  const opts = { deploymentEnv, version: a.version, force: a.force, plan: a.plan };
  switch (step) {
    case 'build':
      runShellStep('build.sh', []);
      break;
    case '00-enclave-image':
      await enclaveImageStep(opts);
      break;
    case '01-l1':
      await l1Step(opts);
      break;
    case '02-l2':
      // Every L2 tx is sent from the version's operator account; provision and fund it before the
      // token deploy it pays for.
      if (!a.plan) {
        await ensureL2Account(opts);
      }
      await deployL2Token(opts);
      break;
    case '03-enclave-fleet':
      await enclaveFleetStep(opts);
      break;
    case '04-register':
      await ensureL2Account(opts);
      await registerEnclave(opts);
      break;
    case '05-manifest':
      await updateDeploymentEnvManifest(opts);
      break;
    case '06-relayer':
      await relayerStep(opts);
      break;
    case '07-resolver-cutover':
      await resolverCutover(opts);
      break;
    case '08-fund-subsidies':
      await fundSubsidies(opts);
      break;
    case '09-smoke':
      await smoke(opts);
      break;
  }
}

/** Tools the selected steps shell out to. Failing up front is friendlier than failing mid-deploy. */
function toolsFor(steps: readonly Step[]): string[] {
  const tools = new Set(['node']);
  const has = (s: Step): boolean => steps.includes(s);
  const shellsOut = has('build') || has('00-enclave-image') || has('06-relayer') || has('07-resolver-cutover');
  if (shellsOut) {
    tools.add('bash'); // build.sh / fleet-stage.sh / relayer-stage.sh / deployment-env-services-stage.sh are spawned via bash
  }
  if (shellsOut || has('01-l1') || has('05-manifest')) {
    tools.add('git');
  }
  if (has('01-l1')) {
    tools.add(FORGE); // forge broadcast + keystore's `cast`
    tools.add(CAST);
  }
  if (has('00-enclave-image') || has('06-relayer') || has('07-resolver-cutover')) {
    for (const t of ['aws', 'docker', 'jq']) {
      tools.add(t);
    }
  }
  if (has('03-enclave-fleet')) {
    tools.add('aws');
  }
  if (has('07-resolver-cutover')) {
    tools.add('curl'); // resolver-gateway-stage.sh smoke-checks the gateway's /health
  }
  return [...tools];
}

async function deploy(args: readonly string[]): Promise<void> {
  const a = parseDeployArgs(args);
  const deploymentEnv = parseDeploymentEnvFlag(args);
  const state = VersionState.forDeploymentEnv(deploymentEnv, a.version);
  const steps = selectSteps(a, profileFor(deploymentEnv));

  log(
    `\noxide per-version deploy: deploymentEnv=${deploymentEnv} version=${a.version} region=${region()} steps=${steps.join(',')}`,
  );

  requireTools(toolsFor(steps));
  // The account guard needs AWS; a build-only run doesn't.
  if (steps.some(s => s !== 'build')) {
    const account = await accountGuard(deploymentEnv);
    log(`account guard ok (${account}).`);
  }

  for (const step of steps) {
    log(`\n════════ ${step} ════════`);
    await runStep(step, a, deploymentEnv);
  }

  if (!a.plan && !a.only) {
    const [portal, l2Token, enclaveUrl, relayerAddress] = await Promise.all([
      state.getPortal(),
      state.getL2Token(),
      state.getEnclaveUrl(),
      state.getRelayerAddress(),
    ]);
    log(`\nDeploy complete for '${a.version}'.`);
    log(`  portal      : ${portal ?? '(unset)'}`);
    log(`  l2 token    : ${l2Token ?? '(unset)'}`);
    log(`  enclave url : ${enclaveUrl ?? '(unset)'}`);
    log(`  relayer eoa : ${relayerAddress ?? '(unset)'}`);
  }
}

function region(): string {
  return process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command === 'seed') {
    await seed(argv.slice(1));
  } else if (command === 'import') {
    await importDeploymentEnv(argv.slice(1));
  } else if (command === 'teardown') {
    await teardown(argv.slice(1));
  } else {
    // Default: a deploy. All args are flags.
    await deploy(argv);
  }
}

runAsScript(import.meta.url, main);
