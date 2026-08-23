import { confirmPhrase } from '@oxide/deploy-lib/approval.js';
import { deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { type EnvProfile, profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { StepPreconditions } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';

import { runAsScript } from '../lib/entrypoint.js';
import { applyResolverServicesStack, destroyResolverServicesStack } from '../lib/resolver_services_stack.js';
import { liveResolverBlock, stageServices } from '../lib/stage_services.js';
import { requireVersionLabel } from './cli_args.js';
import { preflight } from './preflight.js';
import { seedResolver } from './seed_resolver.js';
import { preconditions as ensPreconditions, run as ensStep } from './steps/ens.js';
import { publishResolverEndpoints } from './steps/publish_manifest.js';
import { preconditions as cutoverPreconditions, run as resolverCutover } from './steps/resolver_cutover.js';
import { run as resolverSignupStep, preconditions as signupPreconditions } from './steps/resolver_record.js';
import { preconditions as broadcasterPreconditions, run as sipaBroadcasterStep } from './steps/sipa_broadcaster.js';

/**
 * The resolver deployable: the resolver's two halves, account-service, ENS, and the go-live. Its `apply`
 * runs once per environment; after that it only moves when a version goes live, and the cutover is the
 * go-live: until it runs, a deployed version has nothing pointing at it, and re-running it against the
 * previous version is the rollback.
 *
 *   oxide resolver apply   --env <name> [--only <step>] [--force]
 *   oxide resolver seed    --env <name> --aztec-node-url <url> [ENS flags]
 *   oxide resolver destroy --env <name> [--yes]
 *   oxide resolver cutover  --env <name> --version v4 [--plan]
 *
 * The relayer is a deployable of its own and has its own verbs, `oxide relayer apply|seed`.
 *
 * Steps: ens, sipa-broadcaster, resolver-record, services, publish-endpoints. The profile skips ens where the
 * env has no name of its own. `services` applies the `infra/resolver/services` Terraform root, records the
 * host and images it produced, and stages the units; the resolver watcher is staged *disabled* before the
 * first cutover and re-staged against whichever version is live after one. `publish-endpoints` announces this
 * unit's two endpoints into the env manifest and touches no other key in it.
 *
 * The two commands are cleanly split: `apply` builds images and applies Terraform, `cutover` does
 * neither — it re-points the record and restages the watcher from what `apply` recorded.
 *
 * Hand-run under an admin session today. `oxide-resolver-deploy` carries the grants for everything here.
 */

const APPLY_STEPS = ['ens', 'sipa-broadcaster', 'resolver-record', 'services', 'publish-endpoints'] as const;
type ApplyStep = (typeof APPLY_STEPS)[number];

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

/** The steps a profile runs. Only ENS is optional — an env without a name of its own skips it. */
function applyStepsFor(profile: EnvProfile): ApplyStep[] {
  return APPLY_STEPS.filter(s => s !== 'ens' || profile.doesEns);
}

async function runApplyStep(step: ApplyStep, env: Env, force: boolean, state: ResolverState): Promise<void> {
  switch (step) {
    case 'ens':
      await ensStep({ env, force });
      break;
    case 'sipa-broadcaster':
      await sipaBroadcasterStep({ env, force });
      break;
    case 'resolver-record':
      await resolverSignupStep({ env, force });
      break;
    case 'services': {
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
    case 'publish-endpoints':
      await publishResolverEndpoints({ env });
      break;
  }
}

function selectApplySteps(args: readonly string[], profile: EnvProfile): ApplyStep[] {
  const steps = applyStepsFor(profile);
  for (const s of APPLY_STEPS.filter(s => !steps.includes(s))) {
    log(`step ${s}: skipped (env profile: ${profile.env}).`);
  }
  for (const gone of ['from', 'to']) {
    if (parseStringFlag(args, gone)) {
      throw new Error(`--${gone} moved to the orchestrator: oxide env apply --env <e> --${gone} <node>.`);
    }
  }
  const only = parseStringFlag(args, 'only');
  if (!only) {
    return steps;
  }
  if (!APPLY_STEPS.includes(only as ApplyStep)) {
    throw new Error(`unknown --only step '${only}' (one of: ${APPLY_STEPS.join(', ')}).`);
  }
  if (!steps.includes(only as ApplyStep)) {
    throw new Error(`--only '${only}' is not part of the '${profile.env}' step sequence (${steps.join(', ')}).`);
  }
  return [only as ApplyStep];
}

/** Declared per step; a step with none contributes nothing. `ens` reads what `resolver-record` reads. */
function preconditionsFor(steps: readonly ApplyStep[], env: Env): StepPreconditions[] {
  return steps.flatMap((step): StepPreconditions[] => {
    if (step === 'ens') {
      return [{ step, preconditions: [...ensPreconditions({ env }), ...signupPreconditions({ env })] }];
    }
    if (step === 'sipa-broadcaster') {
      return [{ step, preconditions: broadcasterPreconditions({ env }) }];
    }
    return step === 'resolver-record' ? [{ step, preconditions: signupPreconditions({ env }) }] : [];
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

/**
 * Tear the env's services root down. The ENS name, the resolver record and the env's contracts are not
 * touched: they are on chain or in a registry that outlives the compute, and destroying compute is the only
 * thing this unit created that can be destroyed.
 */
async function destroy(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  log(`\noxide resolver destroy: env=${env}`);
  if (!argv.includes('--yes')) {
    await confirmPhrase(`Destroy the resolver services host and gateway on '${env}'?`, `destroy ${env}`);
  }
  await destroyResolverServicesStack(ResolverState.forEnv(env));
  log(`\nResolver services destroyed on '${env}'. The record, the name and the contracts remain.`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  switch (command) {
    case 'seed':
      await seedResolver(argv.slice(1));
      break;
    case 'apply':
      await apply(argv.slice(1));
      break;
    case 'cutover':
      await cutover(argv.slice(1));
      break;
    case 'destroy':
      await destroy(argv.slice(1));
      break;
    default:
      throw new Error(`unknown subcommand '${command ?? ''}' (one of: seed, apply, cutover, destroy).`);
  }
}

runAsScript(import.meta.url, main);
