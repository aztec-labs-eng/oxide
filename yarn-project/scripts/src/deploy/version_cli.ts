import { approve } from '@oxide/deploy-lib/approval.js';
import { buildStaleness } from '@oxide/deploy-lib/build_digest.js';
import { parseEnvFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { Precondition, StepPreconditions } from '@oxide/deploy-lib/preconditions.js';
import type { Env } from '@oxide/deploy-lib/state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../lib/entrypoint.js';
import { run as smoke } from '../post_deploy/smoke.js';
import { type DeployArgs, type Step, type StepOpts, parseDeployArgs, selectSteps } from './cli_args.js';
import { run as deployL2Token, preconditions as l2Preconditions } from './deploy_l2_token.js';
import { run as ensureL2Account } from './ensure_l2_account.js';
import { accountGuard, requireTools } from './guards.js';
import { importEnv } from './import_env.js';
import { preflight } from './preflight.js';
import { run as registerEnclave, preconditions as registerPreconditions } from './register_enclave.js';
import { seed } from './seed.js';
import { run as enclaveFleetStep, preconditions as fleetPreconditions } from './steps/enclave_fleet.js';
import { run as fundSubsidies, preconditions as fundSubsidiesPreconditions } from './steps/fund_subsidies.js';
import { preconditions as l1Preconditions, run as l1Step } from './steps/l1.js';
import { preconditions as publishPreconditions, run as versionManifest } from './steps/version_manifest.js';
import { teardown } from './teardown.js';

/**
 * Unit 2 of the deploy: the per-version oxide protocol. It stands a version's portal up, proves it with
 * the smoke test, and publishes it — and does nothing outward-facing. No resolver record moves, no service
 * restarts, no user can reach the new version until `oxide resolver cutover` points something at it. The
 * only thing it needs from unit 1 is the env's AccountRegistry address; it needs nothing from unit 3. The
 * FPC funding that used to break that claim is `oxide env fund-fpc`, because it waits on the relayer.
 *
 * The TS steps run in-process through the typed `VersionState`; the genuinely-shell steps (build, forge
 * broadcast, enclave staging) are spawned from `deploy/`. This script is invoked by the thin
 * `oxide version deploy` entrypoint.
 *
 *   oxide version deploy   --env <name> --version v4 [--from <step>] [--to <step>] [--only <step>] [--plan]
 *     [--force] [--yes]
 *   oxide version seed     --env <name> --version v4 --aztec-node-url <url> [--rollup-version N]
 *     [--fee-juice-amount <base-units>] [--fpc-beneficiary 0x…]   (01-l1 requires the FPC beneficiary)
 *   oxide version import   --env <name> --version v4 --from-env <name> [--from-profile <p>]
 *     [--plan] [--force]
 *   oxide version teardown --env <name> --version v4 [--complete] [--yes]
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

async function runStep(step: Step, a: DeployArgs, env: Env): Promise<void> {
  const opts = { env, version: a.version, force: a.force, plan: a.plan };
  switch (step) {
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
    case '05-fund-subsidies':
      await fundSubsidies(opts);
      break;
    case '06-smoke':
      await smoke(opts);
      break;
    case '07-publish':
      await versionManifest(opts);
      break;
  }
}

/** Tools the selected steps shell out to. Failing up front is friendlier than failing mid-deploy. */
function toolsFor(steps: readonly Step[]): string[] {
  const tools = new Set(['node']);
  const has = (s: Step): boolean => steps.includes(s);
  if (has('03-enclave-fleet')) {
    tools.add('bash'); // build/enclave-fleet.sh is spawned via bash
  }
  if (has('01-l1') || has('03-enclave-fleet') || has('07-publish')) {
    tools.add('git');
  }
  if (has('01-l1')) {
    tools.add('forge'); // forge broadcast + keystore's `cast`
    tools.add('cast');
  }
  if (has('03-enclave-fleet')) {
    for (const t of ['aws', 'docker', 'jq', 'terraform']) {
      tools.add(t); // the fleet is a Terraform root fed by a locally-built, pushed image
    }
  }
  return [...tools];
}

/** Steps that read what `oxide build` produced — verifiers, ABIs, vks, the compiled TS. */
const ARTIFACT_CONSUMERS: readonly Step[] = ['01-l1', '02-l2', '03-enclave-fleet', '07-publish'];

/** Every selected step's declared preconditions, plus the build the run as a whole consumes. */
function preconditionsFor(steps: readonly Step[], opts: StepOpts): StepPreconditions[] {
  const declared: Partial<Record<Step, (o: StepOpts) => Precondition[]>> = {
    '01-l1': l1Preconditions,
    '02-l2': l2Preconditions,
    '03-enclave-fleet': fleetPreconditions,
    '04-register': registerPreconditions,
    '05-fund-subsidies': fundSubsidiesPreconditions,
    '07-publish': publishPreconditions,
  };
  const perStep = steps.flatMap(step => {
    const declare = declared[step];
    return declare ? [{ step, preconditions: declare(opts) }] : [];
  });
  if (!steps.some(s => ARTIFACT_CONSUMERS.includes(s))) {
    return perStep;
  }
  return [
    {
      step: 'build',
      preconditions: [{ name: 'artifacts-current', check: () => Promise.resolve(buildStaleness(REPO_ROOT)) }],
    },
    ...perStep,
  ];
}

async function deploy(args: readonly string[]): Promise<void> {
  const a = parseDeployArgs(args);
  const env = parseEnvFlag(args);
  const state = VersionState.forEnv(env, a.version);
  const profile = profileFor(env);
  const steps = selectSteps(a, profile);

  log(`\noxide version deploy: env=${env} version=${a.version} region=${region()} steps=${steps.join(',')}`);

  requireTools(toolsFor(steps));
  const account = await accountGuard(state);
  log(`account guard ok (${account}).`);
  const opts = { env, version: a.version, force: a.force, plan: a.plan, approved: true };
  await preflight(preconditionsFor(steps, opts), steps, { plan: a.plan, log });

  // Asked here, once, before anything runs — not inside the step that broadcasts.
  if (!a.plan) {
    await approve(env, {
      yes: a.yes,
      question: `Deploy '${a.version}' to '${env}' (${steps.join(', ')})?`,
      phrase: a.version,
    });
  }

  for (const step of steps) {
    log(`\n════════ ${step} ════════`);
    await runStep(step, a, env);
  }

  if (!a.plan && !a.only) {
    const [portal, l2Token, enclaveUrl] = await Promise.all([
      state.getPortal(),
      state.getL2Token(),
      state.getEnclaveUrl(),
    ]);
    log(`\nDeploy complete for '${a.version}'. Nothing points at it yet.`);
    log(`  portal      : ${portal ?? '(unset)'}`);
    log(`  l2 token    : ${l2Token ?? '(unset)'}`);
    log(`  enclave url : ${enclaveUrl ?? '(unset)'}`);
    if (profile.requiresRelayer && profile.l1Token === 'deploy-test') {
      log(`\nFPC fee juice needs the relayer up: oxide env fund-fpc --env ${env} --version ${a.version}`);
    }
    log(`\nGo live with: oxide resolver cutover --env ${env} --version ${a.version}`);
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
