import type { DeploymentEnv } from '@oxide/deploy-lib/deployment_env.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { stageServices } from '../lib/stage_services.js';
import { run as smoke } from '../post_deploy/smoke.js';
import type { DeployArgs, Step, StepOpts } from './cli_args.js';
import { run as deployL2Token } from './deploy_l2_token.js';
import { run as ensureL2Account } from './ensure_l2_account.js';
import { run as registerEnclave } from './register_enclave.js';
import { run as envL1Step } from './steps/deployment_env_l1.js';
import type { StepDeps } from './steps/deps.js';
import { run as enclaveFleetStep } from './steps/enclave_fleet.js';
import { run as ensStep } from './steps/ens.js';
import { run as fundSubsidies } from './steps/fund_subsidies.js';
import { run as l1Step } from './steps/l1.js';
import { run as l1ObserverStep } from './steps/l1_observer.js';
import { run as relayerStep } from './steps/relayer.js';
import { run as resolverCutover } from './steps/resolver_cutover.js';
import { run as resolverSignupStep } from './steps/resolver_signup.js';
import { run as updateDeploymentEnvManifest } from './update_deployment_env_manifest.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEPLOY_DIR = path.join(REPO_ROOT, 'deploy');

/** Spawn one of the genuinely-shell steps, inheriting stdio + the bridged credentials env. */
function runShellStep(script: string, args: readonly string[]): void {
  const scriptPath = path.join(DEPLOY_DIR, script);
  const result = spawnSync('bash', [scriptPath, ...args], { stdio: 'inherit', env: process.env });
  if (result.status !== 0) {
    throw new Error(`${script} ${args.join(' ')} failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
}

/** One per-version step, as `deploy/deploy` and a rehearsal run it. */
export async function runVersionStep(
  step: Step,
  a: DeployArgs,
  deploymentEnv: DeploymentEnv,
  deps: StepDeps,
  argv?: readonly string[],
): Promise<void> {
  const opts: StepOpts = { deploymentEnv, version: a.version, force: a.force, plan: a.plan, deps, argv };
  switch (step) {
    case 'build':
      runShellStep('build.sh', []);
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

export const DEPLOYMENT_ENV_STEPS = [
  '01-contracts',
  '02-ens',
  '03-resolver-signup',
  '04-services',
  '06-l1-observer',
] as const;
export type DeploymentEnvStep = (typeof DEPLOYMENT_ENV_STEPS)[number];

/** One deployment env step, as `deploy-deployment-env` and a rehearsal run it. `deps.envState` is required. */
export async function runDeploymentEnvStep(
  step: DeploymentEnvStep,
  opts: { deploymentEnv: DeploymentEnv; force: boolean; deps: StepDeps; argv?: readonly string[] },
): Promise<void> {
  const state = opts.deps.envState;
  if (!state) {
    throw new Error(`${step} needs the deployment env state.`);
  }
  const stepOpts: StepOpts = { deploymentEnv: opts.deploymentEnv, force: opts.force, deps: opts.deps, argv: opts.argv };
  switch (step) {
    case '01-contracts':
      await envL1Step(stepOpts);
      break;
    case '02-ens':
      await ensStep(stepOpts);
      break;
    case '03-resolver-signup':
      await resolverSignupStep(stepOpts);
      break;
    case '04-services':
      // No resolver block: the resolver watcher is staged disabled until a version cutover starts it.
      await stageServices(state, { force: opts.force });
      break;
    case '06-l1-observer':
      await l1ObserverStep(stepOpts);
      break;
  }
}
