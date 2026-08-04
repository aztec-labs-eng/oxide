import { parseEnvFlag } from '@oxide/deploy-lib/aws_env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { DeployEnv } from '@oxide/deploy-lib/state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../lib/entrypoint.js';
import { run as smoke } from '../post_deploy/smoke.js';
import { type DeployArgs, type Step, parseDeployArgs, selectSteps } from './cli_args.js';
import { run as deployL2Token } from './deploy_l2_token.js';
import { run as ensureL2Account } from './ensure_l2_account.js';
import { accountGuard, requireTools } from './guards.js';
import { importEnv } from './import_env.js';
import { run as registerEnclave } from './register_enclave.js';
import { seed } from './seed.js';
import { run as enclaveFleetStep } from './steps/enclave_fleet.js';
import { run as fundSubsidies } from './steps/fund_subsidies.js';
import { run as l1Step } from './steps/l1.js';
import { run as relayerStep } from './steps/relayer.js';
import { run as resolverCutover } from './steps/resolver_cutover.js';
import { teardown } from './teardown.js';
import { run as updateEnvRegistry } from './update_env_registry.js';

/**
 * The per-version deploy orchestrator. Owns the step sequence, the idempotency checks, and the
 * seed/teardown subcommands. The TS steps run in-process through the typed `VersionState`; the
 * genuinely-shell steps (build, forge broadcast, enclave/service host staging) are spawned from
 * `deploy/`. This script is invoked by the thin `deploy/deploy` entrypoint.
 *
 *   deploy/deploy --version v4 [--from <step>] [--to <step>] [--only <step>] [--plan] [--force] [--yes]
 *   deploy/deploy seed --version v4 --aztec-node-url <url> --sponsored-fpc 0x… [--rollup-version N]
 *     [--relayer-key 0x…]
 *   deploy/deploy seed --env prod --version v4 --aztec-node-url <url> [--rollup-version N]
 *     [--fee-juice-amount <base-units>]   (fee-juice envs: no sponsored FPC, no relayer key)
 *   deploy/deploy import --version v4 --from-env <env> [--from-profile <p>] [--plan] [--force]
 *   deploy/deploy teardown --version v4 [--complete] [--yes]
 *
 * Step sequence and fee/relayer behavior follow the env profile (lib/env_profile.ts).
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

/** Friendly precondition: steps that act on the enclave need it staged first. */
async function requireEnclave(state: VersionState): Promise<void> {
  if (!(await state.hasEnclave())) {
    throw new Error(`no enclave for '${state.version}' — run the 03-enclave-fleet step first.`);
  }
}

async function runStep(step: Step, a: DeployArgs, state: VersionState, env: DeployEnv): Promise<void> {
  const opts = { env, version: a.version, force: a.force, plan: a.plan };
  switch (step) {
    case 'build':
      runShellStep('build.sh', []);
      break;
    case '01-l1':
      await l1Step(opts);
      break;
    case '02-l2':
      // Fee-juice envs send every L2 tx from the version's operator account; provision it before
      // the token deploy it pays for.
      if (profileFor(env).feePayment === 'fee-juice' && !a.plan) {
        await ensureL2Account(opts);
      }
      await deployL2Token(opts);
      break;
    case '03-enclave-fleet':
      await enclaveFleetStep(opts);
      break;
    case '04-register':
      await requireEnclave(state);
      await ensureL2Account(opts);
      await registerEnclave(opts);
      break;
    case '05-registry':
      await updateEnvRegistry(opts);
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
      await requireEnclave(state);
      await smoke(opts);
      break;
  }
}

/** Tools the selected steps shell out to. Failing up front is friendlier than failing mid-deploy. */
function toolsFor(steps: readonly Step[]): string[] {
  const tools = new Set(['node']);
  const has = (s: Step): boolean => steps.includes(s);
  const shellsOut = has('build') || has('03-enclave-fleet') || has('06-relayer') || has('07-resolver-cutover');
  if (shellsOut) {
    tools.add('bash'); // build.sh / fleet-stage.sh / relayer-stage.sh / env-services-stage.sh are spawned via bash
  }
  if (shellsOut || has('01-l1') || has('05-registry')) {
    tools.add('git');
  }
  if (has('01-l1')) {
    tools.add('forge'); // forge broadcast + keystore's `cast`
    tools.add('cast');
  }
  if (has('03-enclave-fleet') || has('06-relayer') || has('07-resolver-cutover')) {
    for (const t of ['aws', 'docker', 'jq']) {
      tools.add(t);
    }
  }
  if (has('07-resolver-cutover')) {
    tools.add('curl'); // resolver-gateway-stage.sh smoke-checks the gateway's /health
  }
  return [...tools];
}

async function deploy(args: readonly string[]): Promise<void> {
  const a = parseDeployArgs(args);
  const env = parseEnvFlag(args);
  const state = VersionState.forEnv(env, a.version);
  const steps = selectSteps(a, profileFor(env));

  log(`\noxide per-version deploy: env=${env} version=${a.version} region=${region()} steps=${steps.join(',')}`);

  requireTools(toolsFor(steps));
  // The account guard needs AWS; a build-only run doesn't.
  if (steps.some(s => s !== 'build')) {
    const account = await accountGuard(state);
    log(`account guard ok (${account}).`);
  }

  for (const step of steps) {
    log(`\n════════ ${step} ════════`);
    await runStep(step, a, state, env);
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
    await importEnv(argv.slice(1));
  } else if (command === 'teardown') {
    await teardown(argv.slice(1));
  } else {
    // Default: a deploy. All args are flags.
    await deploy(argv);
  }
}

runAsScript(import.meta.url, main);
