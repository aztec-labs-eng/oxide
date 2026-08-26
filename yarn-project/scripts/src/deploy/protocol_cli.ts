import { approve } from '@oxide/deploy-lib/approval.js';
import { buildStaleness } from '@oxide/deploy-lib/build_digest.js';
import { parseEnvFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { Precondition, StepPreconditions } from '@oxide/deploy-lib/preconditions.js';
import type { Env } from '@oxide/deploy-lib/state.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { run as smoke } from '../post_deploy/smoke.js';
import {
  type DeployArgs,
  type Step,
  type StepOpts,
  parseDeployArgs,
  parseRegistrarArgs,
  selectSteps,
} from './cli_args.js';
import { run as ensureL2Account } from './ensure_l2_account.js';
import { accountGuard, requireTools } from './guards.js';
import { importEnv } from './import_env.js';
import { preflight } from './preflight.js';
import { seed } from './seed.js';
import { run as enclaveFleetStep, preconditions as fleetPreconditions } from './steps/enclave_fleet.js';
import { run as registerEnclave, preconditions as registerPreconditions } from './steps/fleet_launch.js';
import { run as fundSubsidies, preconditions as fundSubsidiesPreconditions } from './steps/fund_subsidies.js';
import { run as deployL2Token, preconditions as l2Preconditions } from './steps/l2_contracts.js';
import { preconditions as l1Preconditions, run as l1Step } from './steps/portal_contracts.js';
import { rolloutRegistrar } from './steps/registrar.js';
import { teardown } from './teardown.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

async function runStep(step: Step, a: DeployArgs, env: Env): Promise<void> {
  const opts = { env, version: a.version, force: a.force, plan: a.plan };
  switch (step) {
    case 'portal-contracts':
      await l1Step(opts);
      break;
    case 'l2-contracts':
      if (!a.plan) {
        await ensureL2Account(opts);
      }
      await deployL2Token(opts);
      break;
    case 'enclave-fleet':
      await enclaveFleetStep(opts);
      break;
    case 'fleet-launch':
      await ensureL2Account(opts);
      await registerEnclave(opts);
      break;
    case 'fund-subsidies':
      await fundSubsidies(opts);
      break;
    case 'smoke':
      await smoke(opts);
      break;
  }
}

function toolsFor(steps: readonly Step[]): string[] {
  const tools = new Set(['node']);
  const has = (s: Step): boolean => steps.includes(s);
  if (has('enclave-fleet')) {
    tools.add('bash');
  }
  if (has('portal-contracts') || has('enclave-fleet')) {
    tools.add('git');
  }
  if (has('portal-contracts')) {
    tools.add('forge');
    tools.add('cast');
  }
  if (has('enclave-fleet')) {
    for (const t of ['aws', 'docker', 'jq', 'terraform']) {
      tools.add(t);
    }
  }
  return [...tools];
}

const ARTIFACT_CONSUMERS: readonly Step[] = ['portal-contracts', 'l2-contracts', 'enclave-fleet'];

function preconditionsFor(steps: readonly Step[], opts: StepOpts): StepPreconditions[] {
  const declared: Partial<Record<Step, (o: StepOpts) => Precondition[]>> = {
    'portal-contracts': l1Preconditions,
    'l2-contracts': l2Preconditions,
    'enclave-fleet': fleetPreconditions,
    'fleet-launch': registerPreconditions,
    'fund-subsidies': fundSubsidiesPreconditions,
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
  const state = ProtocolVersionState.forEnv(env, a.version);
  const profile = profileFor(env);
  const steps = selectSteps(a, profile);

  log(`\noxide protocol deploy: env=${env} version=${a.version} region=${region()} steps=${steps.join(',')}`);

  requireTools(toolsFor(steps));
  const account = await accountGuard(state);
  log(`account guard ok (${account}).`);
  const opts = { env, version: a.version, force: a.force, plan: a.plan, approved: true };
  await preflight(preconditionsFor(steps, opts), steps, { plan: a.plan, log });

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
      log(`\nPrepare the FPC route: oxide env uniswap-pool --env ${env} --version ${a.version}`);
      log(`Then fund it with the relayer up: oxide env fund-fpc --env ${env} --version ${a.version}`);
    }
    log(`\nGo live with: oxide resolver cutover --env ${env} --version ${a.version}`);
  }
}

async function registrar(args: readonly string[]): Promise<void> {
  const env = parseEnvFlag(args);
  const parsed = parseRegistrarArgs(args);
  const state = ProtocolVersionState.forEnv(env, parsed.version);
  log(`\noxide protocol registrar: env=${env} version=${parsed.version} region=${region()}`);
  requireTools(['node', 'aws', 'docker', 'terraform']);
  const account = await accountGuard(state);
  log(`account guard ok (${account}).`);
  await approve(env, {
    yes: parsed.yes,
    question: `Roll out a fresh registrar image for '${parsed.version}' in '${env}'?`,
    phrase: parsed.version,
  });
  await rolloutRegistrar({ env, version: parsed.version });
}

function region(): string {
  return process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';
}

export const verbs = { deploy, registrar, seed, import: importEnv, teardown };
