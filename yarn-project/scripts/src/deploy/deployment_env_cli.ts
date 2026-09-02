import { type DeploymentEnv, parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { type DeploymentEnvProfile, profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';

import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../lib/entrypoint.js';
import { stageServices } from '../lib/stage_services.js';
import { accountGuard } from './guards.js';
import { run as envL1Step } from './steps/deployment_env_l1.js';
import { run as envPublishStep } from './steps/deployment_env_publish.js';
import { run as ensStep } from './steps/ens.js';
import { run as l1ObserverStep } from './steps/l1_observer.js';
import { run as resolverSignupStep } from './steps/resolver_signup.js';

/**
 * One-time setup of an environment (dev / staging / prod): the permanent pieces every release shares.
 * Owns the deployment env L1 contracts, the ENS resolver wiring, the resolver-record signup (placeholder pool),
 * the off-chain service hosting, and the `shared` block publish. The per-release stack is `cli.ts`'s job.
 *
 *   deploy/deploy-deployment-env --deployment-env <name> [--from <step>] [--to <step>] [--only <step>]
 *                                [--force] [--force-contracts [--confirm-contracts <name>]]
 *
 * Steps: 01-contracts, 02-ens, 03-resolver-signup, 04-services, 05-publish, 06-l1-observer. The deployment
 * env profile (lib/deployment_env_profile.ts) skips 02-ens and 04-services where they don't apply; explicitly
 * naming a skipped step errors. The observer reads the published shared block, so it runs last.
 *
 * `--force` restages 04-services under a fresh image tag (ECR tags are immutable), which is routine.
 * `--force-contracts` redeploys 01-contracts, which replaces a live environment's whole contract stack; it is
 * deliberately a separate flag and prompts for the env name (`--confirm-contracts <name>` confirms off a TTY).
 *
 * Prerequisites (run with admin creds, NOT the deploy role): the bootstrap + `seed_deployment_env_keys` +
 * `seed-secrets.sh`. The resolver watcher is NOT started here — it is staged disabled and boots at the
 * per-version resolver cutover, which supplies its version-specific config. The relayer is fully
 * version-owned (its own host per version) and never touches the deployment env deploy.
 */

const DEPLOYMENT_ENV_STEPS = [
  '01-contracts',
  '02-ens',
  '03-resolver-signup',
  '04-services',
  '05-publish',
  '06-l1-observer',
] as const;
type DeploymentEnvStep = (typeof DEPLOYMENT_ENV_STEPS)[number];

/** The deployment env steps a profile runs. 01-contracts, 03-resolver-signup, 05-publish, and 06-l1-observer run everywhere. */
function deploymentEnvStepsFor(profile: DeploymentEnvProfile): DeploymentEnvStep[] {
  return DEPLOYMENT_ENV_STEPS.filter(s => {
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

interface ForceFlags {
  services: boolean;
  contracts: boolean;
}

async function runStep(
  step: DeploymentEnvStep,
  deploymentEnv: DeploymentEnv,
  force: ForceFlags,
  state: DeploymentEnvState,
): Promise<void> {
  const opts = { deploymentEnv, force: force.services };
  switch (step) {
    case '01-contracts':
      await envL1Step({ deploymentEnv, force: force.contracts });
      break;
    case '02-ens':
      await ensStep(opts);
      break;
    case '03-resolver-signup':
      await resolverSignupStep(opts);
      break;
    case '04-services':
      // No resolver block: the resolver watcher is staged disabled until a version cutover starts it.
      await stageServices(state, { force: force.services });
      break;
    case '05-publish':
      await envPublishStep(opts);
      break;
    case '06-l1-observer':
      await l1ObserverStep(opts);
      break;
  }
}

function selectSteps(args: readonly string[], profile: DeploymentEnvProfile): DeploymentEnvStep[] {
  const steps = deploymentEnvStepsFor(profile);
  const skipped = DEPLOYMENT_ENV_STEPS.filter(s => !steps.includes(s));
  const only = parseStringFlag(args, 'only');
  const from = parseStringFlag(args, 'from');
  const to = parseStringFlag(args, 'to');
  const check = (s: string | undefined, flag: string): void => {
    if (!s) {
      return;
    }
    if (!DEPLOYMENT_ENV_STEPS.includes(s as DeploymentEnvStep)) {
      throw new Error(`unknown --${flag} step '${s}' (one of: ${DEPLOYMENT_ENV_STEPS.join(', ')}).`);
    }
    if (!steps.includes(s as DeploymentEnvStep)) {
      throw new Error(
        `--${flag} '${s}' is not part of the '${profile.deploymentEnv}' step sequence (${steps.join(', ')}).`,
      );
    }
  };
  check(only, 'only');
  check(from, 'from');
  check(to, 'to');
  for (const s of skipped) {
    log(`step ${s}: skipped (deployment env profile: ${profile.deploymentEnv}).`);
  }
  if (only) {
    return [only as DeploymentEnvStep];
  }
  const start = from ? steps.indexOf(from as DeploymentEnvStep) : 0;
  const end = to ? steps.indexOf(to as DeploymentEnvStep) : steps.length - 1;
  return steps.slice(start, end + 1);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const deploymentEnv = parseDeploymentEnvFlag(argv);
  const force: ForceFlags = { services: argv.includes('--force'), contracts: argv.includes('--force-contracts') };
  const steps = selectSteps(argv, profileFor(deploymentEnv));
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  await accountGuard(deploymentEnv);

  // Surface the deployer/record-owner/bundler addresses up front; they must be funded.
  const deployer = privateKeyToAccount((await state.deployerKey()) as `0x${string}`).address;
  log(`\noxide deployment-env deploy: deployment-env=${deploymentEnv} deployer=${deployer} steps=${steps.join(',')}`);

  for (const step of steps) {
    log(`\n════════ ${step} ════════`);
    await runStep(step, deploymentEnv, force, state);
  }

  log(`\nEnv deploy complete for '${deploymentEnv}'. Shared contracts: ${JSON.stringify(await state.getContracts())}`);
}

runAsScript(import.meta.url, main);
