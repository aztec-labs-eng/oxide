import { deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { type EnvProfile, profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { StepPreconditions } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';

import { runAsScript } from '../lib/entrypoint.js';
import { applyResolverServicesStack } from '../lib/resolver_services_stack.js';
import { liveResolverBlock, stageServices } from '../lib/stage_services.js';
import { requireVersionLabel } from './cli_args.js';
import { preflight } from './preflight.js';
import { preconditions as ensPreconditions, run as ensStep } from './steps/ens.js';
import { publishResolverEndpoints } from './steps/publish_manifest.js';
import { preconditions as cutoverPreconditions, run as resolverCutover } from './steps/resolver_cutover.js';
import { run as resolverSignupStep, preconditions as signupPreconditions } from './steps/resolver_signup.js';

/**
 * The resolver deployable: the resolver's two halves, account-service, ENS, and the go-live. Its `apply`
 * runs once per environment; after that it only moves when a version goes live, and the cutover is the
 * go-live: until it runs, a deployed version has nothing pointing at it, and re-running it against the
 * previous version is the rollback.
 *
 *   oxide resolver apply   --env <name> [--from <step>] [--to <step>] [--only <step>] [--force]
 *   oxide resolver cutover  --env <name> --version v4 [--plan]
 *
 * The relayer is a deployable of its own and has its own verbs, `oxide relayer apply|seed`.
 *
 * Steps: 01-ens, 02-resolver-signup, 03-services, 04-publish. The profile skips 01-ens where the
 * env has no name of its own. `03-services` applies the `infra/resolver/services` Terraform root, records the
 * host and images it produced, and stages the units; the resolver watcher is staged *disabled* before the
 * first cutover and re-staged against whichever version is live after one. `04-publish` announces this
 * unit's two endpoints into the env manifest and touches no other key in it.
 *
 * The two commands are cleanly split: `apply` builds images and applies Terraform, `cutover` does
 * neither — it re-points the record and restages the watcher from what `apply` recorded.
 *
 * Hand-run under an admin session today. `oxide-resolver-deploy` carries the grants for everything here.
 */

const APPLY_STEPS = ['01-ens', '02-resolver-signup', '03-services', '04-publish'] as const;
type ApplyStep = (typeof APPLY_STEPS)[number];

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

/** The steps a profile runs. Only ENS is optional — an env without a name of its own skips it. */
function applyStepsFor(profile: EnvProfile): ApplyStep[] {
  return APPLY_STEPS.filter(s => s !== '01-ens' || profile.doesEns);
}

async function runApplyStep(step: ApplyStep, env: Env, force: boolean, state: ResolverState): Promise<void> {
  switch (step) {
    case '01-ens':
      await ensStep({ env, force });
      break;
    case '02-resolver-signup':
      await resolverSignupStep({ env, force });
      break;
    case '03-services': {
      // Images, then the stack that runs them, then the units on the host. The host and the images
      // are recorded so a cutover can restage without re-applying the root.
      //
      // The resolver block comes from whichever version is live. Before the first cutover there is
      // none and the watcher is staged disabled, which is correct; after one, staging without a
      // block would install the watcher disabled and stop a running service.
      const staged = await applyResolverServicesStack(state, { force });
      await state.writeStagedServices(staged);
      const live = await state.getLiveVersion();
      if (live) {
        log(`env is live on '${live}': restaging the resolver watcher against it.`);
      }
      await stageServices(state, staged, {
        resolver: live ? await liveResolverBlock(state.env, live) : undefined,
      });
      break;
    }
    case '04-publish':
      await publishResolverEndpoints({ env });
      break;
  }
}

function selectApplySteps(args: readonly string[], profile: EnvProfile): ApplyStep[] {
  const steps = applyStepsFor(profile);
  for (const s of APPLY_STEPS.filter(s => !steps.includes(s))) {
    log(`step ${s}: skipped (env profile: ${profile.env}).`);
  }
  const only = parseStringFlag(args, 'only');
  const from = parseStringFlag(args, 'from');
  const to = parseStringFlag(args, 'to');
  const check = (s: string | undefined, flag: string): void => {
    if (!s) {
      return;
    }
    if (!APPLY_STEPS.includes(s as ApplyStep)) {
      throw new Error(`unknown --${flag} step '${s}' (one of: ${APPLY_STEPS.join(', ')}).`);
    }
    if (!steps.includes(s as ApplyStep)) {
      throw new Error(`--${flag} '${s}' is not part of the '${profile.env}' step sequence (${steps.join(', ')}).`);
    }
  };
  check(only, 'only');
  check(from, 'from');
  check(to, 'to');
  if (only) {
    return [only as ApplyStep];
  }
  const start = from ? steps.indexOf(from as ApplyStep) : 0;
  const end = to ? steps.indexOf(to as ApplyStep) : steps.length - 1;
  return steps.slice(start, end + 1);
}

/** Declared per step; a step with none contributes nothing. `01-ens` reads what `02-resolver-signup` reads. */
function preconditionsFor(steps: readonly ApplyStep[], env: Env): StepPreconditions[] {
  return steps.flatMap((step): StepPreconditions[] => {
    if (step === '01-ens') {
      return [{ step, preconditions: [...ensPreconditions({ env }), ...signupPreconditions({ env })] }];
    }
    return step === '02-resolver-signup' ? [{ step, preconditions: signupPreconditions({ env }) }] : [];
  });
}

async function apply(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const force = argv.includes('--force');
  const steps = selectApplySteps(argv, profileFor(env));
  const state = ResolverState.forEnv(env);
  log(`\noxide resolver apply: env=${env} steps=${steps.join(',')}`);

  await preflight(preconditionsFor(steps, env), steps, { log });

  // Surface the deployer address; it must be funded for anything that broadcasts.
  log(`deployer=${await deployerAddress(state)}`);

  for (const step of steps) {
    log(`\n════════ ${step} ════════`);
    await runApplyStep(step, env, force, state);
  }

  log(`\nResolver apply complete for '${env}'.`);
}

/** The go-live flip, per version. The only user-visible state change in the estate. */
async function cutover(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const version = requireVersionLabel(parseStringFlag(argv, 'version') ?? '');
  const plan = argv.includes('--plan');
  log(`\noxide resolver cutover: env=${env} version=${version}`);

  // Preflight first: it is the pass that proves state is reachable at all, so anything reading state runs after it.
  const opts = { env, version, plan };
  await preflight([{ step: 'cutover', preconditions: cutoverPreconditions(opts) }], ['cutover'], { plan, log });

  const live = await ResolverState.forEnv(env).getLiveVersion();
  log(`\n${live ?? '(nothing live)'} -> ${version}`);
  if (live === version) {
    log(`'${version}' is already live; the flip is idempotent, so this re-asserts the record.`);
  }
  await resolverCutover({ ...opts, force: argv.includes('--force') });
  if (!plan) {
    log(
      `\n'${version}' is live on '${env}'. Roll back with: oxide resolver cutover --env ${env} --version ${live ?? '<prior>'}`,
    );
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  switch (command) {
    case 'apply':
      await apply(argv.slice(1));
      break;
    case 'cutover':
      await cutover(argv.slice(1));
      break;
    default:
      throw new Error(`unknown subcommand '${command ?? ''}' (one of: apply, cutover).`);
  }
}

runAsScript(import.meta.url, main);
