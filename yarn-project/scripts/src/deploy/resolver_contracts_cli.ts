import { deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';

import { preflight } from './preflight.js';
import { run as publishStep } from './steps/publish_manifest.js';
import { preconditions as contractsPreconditions, run as envL1Step } from './steps/registry_contracts.js';

const STEPS = ['registry-contracts', 'publish-contracts'] as const;
type EnvContractsStep = (typeof STEPS)[number];

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

function selectSteps(args: readonly string[]): EnvContractsStep[] {
  const only = parseStringFlag(args, 'only');
  if (!only) {
    return [...STEPS];
  }
  if (!STEPS.includes(only as EnvContractsStep)) {
    throw new Error(`unknown --only step '${only}' (one of: ${STEPS.join(', ')}).`);
  }
  return [only as EnvContractsStep];
}

async function runStep(step: EnvContractsStep, env: Env, force: boolean): Promise<void> {
  if (step === 'registry-contracts') {
    await envL1Step({ env, force });
  } else {
    await publishStep({ env });
  }
}

export async function contracts(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const force = argv.includes('--force');
  const steps = selectSteps(argv);
  const state = ResolverState.forEnv(env);

  const deployer = await deployerAddress(state);
  log(`\noxide resolver contracts: env=${env} deployer=${deployer} steps=${steps.join(',')}`);

  await preflight([{ step: 'registry-contracts', preconditions: contractsPreconditions({ env }) }], steps, { log });

  for (const step of steps) {
    log(`\n════════ ${step} ════════`);
    await runStep(step, env, force);
  }

  log(`\nEcosystem contracts complete for '${env}': ${JSON.stringify(await state.getContracts())}`);
  log(`\nNext: oxide resolver apply --env ${env}`);
}
