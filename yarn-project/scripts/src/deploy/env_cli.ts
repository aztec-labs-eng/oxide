import { privateKeyToAccount } from 'viem/accounts';

import { type DeployEnv, isAwsEnv, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { type EnvProfile, profileFor } from '../lib/env_profile.js';
import { EnvState } from '../lib/env_state.js';
import { stageServices } from '../lib/stage_services.js';
import { run as ensStep } from './steps/ens.js';
import { run as envL1Step } from './steps/env_l1.js';
import { run as envPublishStep } from './steps/env_publish.js';
import { run as resolverSignupStep } from './steps/resolver_signup.js';

/**
 * The ENV-level deploy orchestrator (the sibling of the per-version `cli.ts`). Owns the shared,
 * version-independent layer: the env L1 contracts, the ENS resolver wiring, the resolver-record
 * signup (placeholder pool), the off-chain service hosting, and the `shared` block publish.
 *
 *   deploy/deploy-env [--env dev] [--from <step>] [--to <step>] [--only <step>] [--force]
 *
 * Steps: 01-contracts, 02-ens, 03-resolver-signup, 04-services, 05-publish. The env profile
 * (lib/env_profile.ts) skips 02-ens and 04-services where they don't apply (prod: ENS is a
 * followup; the services are run by other parties); explicitly `--only`-ing a skipped step errors.
 *
 * Prerequisites (run with admin creds, NOT the deploy role): the bootstrap + `seed_env_keys` +
 * `seed-secrets.sh`. resolver-service is NOT started here — it is staged disabled and boots at the
 * per-version resolver cutover, which supplies its version-specific config. The relayer is fully
 * version-owned (its own host per version) and never touches the env deploy.
 */

const ENV_STEPS = ['01-contracts', '02-ens', '03-resolver-signup', '04-services', '05-publish'] as const;
type EnvStep = (typeof ENV_STEPS)[number];

/** The env steps a profile runs. 01-contracts, 03-resolver-signup, and 05-publish run everywhere. */
function envStepsFor(profile: EnvProfile): EnvStep[] {
  return ENV_STEPS.filter(s => {
    if (s === '02-ens') {
      return profile.doesEns;
    }
    if (s === '04-services') {
      return profile.stagesServices;
    }
    return true;
  });
}

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

async function runStep(step: EnvStep, env: DeployEnv, force: boolean, state: EnvState): Promise<void> {
  const opts = { env, force };
  switch (step) {
    case '01-contracts':
      await envL1Step(opts);
      break;
    case '02-ens':
      await ensStep(opts);
      break;
    case '03-resolver-signup':
      await resolverSignupStep(opts);
      break;
    case '04-services':
      // No resolver block: resolver-service is staged disabled until a version cutover starts it.
      await stageServices(state, { force });
      break;
    case '05-publish':
      await envPublishStep(opts);
      break;
  }
}

function selectSteps(args: readonly string[], profile: EnvProfile): EnvStep[] {
  const steps = envStepsFor(profile);
  const skipped = ENV_STEPS.filter(s => !steps.includes(s));
  const only = parseStringFlag(args, 'only');
  const from = parseStringFlag(args, 'from');
  const to = parseStringFlag(args, 'to');
  const check = (s: string | undefined, flag: string): void => {
    if (!s) {
      return;
    }
    if (!ENV_STEPS.includes(s as EnvStep)) {
      throw new Error(`unknown --${flag} step '${s}' (one of: ${ENV_STEPS.join(', ')}).`);
    }
    if (!steps.includes(s as EnvStep)) {
      throw new Error(`--${flag} '${s}' is not part of the '${profile.env}' step sequence (${steps.join(', ')}).`);
    }
  };
  check(only, 'only');
  check(from, 'from');
  check(to, 'to');
  for (const s of skipped) {
    log(`step ${s}: skipped (env profile: ${profile.env}).`);
  }
  if (only) {
    return [only as EnvStep];
  }
  const start = from ? steps.indexOf(from as EnvStep) : 0;
  const end = to ? steps.indexOf(to as EnvStep) : steps.length - 1;
  return steps.slice(start, end + 1);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const env = parseEnvFlag(argv);
  if (!isAwsEnv(env)) {
    throw new Error(`deploy-env requires an AWS env (dev/staging/prod), got --env ${env}.`);
  }
  const force = argv.includes('--force');
  const steps = selectSteps(argv, profileFor(env));
  const state = EnvState.forEnv(env);

  // Surface the deployer/record-owner/bundler addresses up front; they must be funded.
  const deployer = privateKeyToAccount((await state.deployerKey()) as `0x${string}`).address;
  log(`\noxide env deploy: env=${env} deployer=${deployer} steps=${steps.join(',')}`);

  for (const step of steps) {
    log(`\n════════ ${step} ════════`);
    await runStep(step, env, force, state);
  }

  log(`\nEnv deploy complete for '${env}'. Shared contracts: ${JSON.stringify(await state.getContracts())}`);
}

runAsScript(import.meta.url, main);
