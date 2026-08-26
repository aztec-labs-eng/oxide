import { confirmPhrase } from '@oxide/deploy-lib/approval.js';
import { deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { type EnvProfile, profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { StepPreconditions } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';

import { applyResolverServicesStack, destroyResolverServicesStack } from '../lib/resolver_services_stack.js';
import { liveResolverBlock, stageServices } from '../lib/stage_services.js';
import { addRegistrationBeneficiary } from './add_registration_beneficiary.js';
import { requireVersionLabel } from './cli_args.js';
import { preflight } from './preflight.js';
import { healResolverLivenessForApply, preconditions as resolverLivenessPreconditions } from './resolver_liveness.js';
import { seedResolver } from './seed_resolver.js';
import { preconditions as ensPreconditions, run as ensStep } from './steps/ens.js';
import { preconditions as cutoverPreconditions, run as resolverCutover } from './steps/resolver_cutover.js';
import { run as resolverSignupStep, preconditions as signupPreconditions } from './steps/resolver_record.js';
import { preconditions as broadcasterPreconditions, run as sipaBroadcasterStep } from './steps/sipa_broadcaster.js';

const APPLY_STEPS = ['ens', 'sipa-broadcaster', 'resolver-record', 'services'] as const;
type ApplyStep = (typeof APPLY_STEPS)[number];

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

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
      const healed = await healResolverLivenessForApply(state);
      if (healed) {
        log(`WARNING: ${healed}`);
        log('Cleared orphaned resolver liveness; applying services as a cold environment.');
      }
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

function preconditionsFor(steps: readonly ApplyStep[], env: Env): StepPreconditions[] {
  return steps.flatMap((step): StepPreconditions[] => {
    if (step === 'ens') {
      return [{ step, preconditions: [...ensPreconditions({ env }), ...signupPreconditions({ env })] }];
    }
    if (step === 'sipa-broadcaster') {
      return [{ step, preconditions: broadcasterPreconditions({ env }) }];
    }
    if (step === 'resolver-record') {
      return [{ step, preconditions: signupPreconditions({ env }) }];
    }
    return step === 'services' ? [{ step, preconditions: resolverLivenessPreconditions({ env }) }] : [];
  });
}

async function apply(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const force = argv.includes('--force');
  const steps = selectApplySteps(argv, profileFor(env));
  const state = ResolverState.forEnv(env);
  log(`\noxide resolver apply: env=${env} steps=${steps.join(',')}`);

  await preflight(preconditionsFor(steps, env), steps, { log });

  log(`deployer=${await deployerAddress(state)}`);

  for (const step of steps) {
    log(`\n════════ ${step} ════════`);
    await runApplyStep(step, env, force, state);
  }

  log(`\nResolver apply complete for '${env}'.`);
}

async function cutover(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const version = requireVersionLabel(parseStringFlag(argv, 'version') ?? '');
  const plan = argv.includes('--plan');
  log(`\noxide resolver cutover: env=${env} version=${version}`);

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

async function destroy(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  log(`\noxide resolver destroy: env=${env}`);
  if (!argv.includes('--yes')) {
    await confirmPhrase(`Destroy the resolver services host and gateway on '${env}'?`, `destroy ${env}`);
  }
  await destroyResolverServicesStack(ResolverState.forEnv(env));
  log(`\nResolver services destroyed on '${env}'. The record, the name and the contracts remain.`);
}

export const verbs = { seed: seedResolver, apply, cutover, destroy, 'add-beneficiary': addRegistrationBeneficiary };
