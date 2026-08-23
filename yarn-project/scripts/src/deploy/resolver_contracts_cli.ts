import { deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';

import { runAsScript } from '../lib/entrypoint.js';
import { preflight } from './preflight.js';
import { run as publishStep } from './steps/publish_manifest.js';
import { preconditions as contractsPreconditions, run as envL1Step } from './steps/registry_contracts.js';

/**
 * Unit 1 of the deploy: the resolver contracts an environment holds for the life of the environment,
 * deployed once and never per version. The registry stack (resolver-proof verifier + ZKTranscriptLib,
 * AccountRegistry + SIPAFactory, DepositFeeStore), plus the ERC-4337 stack where the profile provisions
 * it. Every version's Pool reads `sipaImplementation()` off this one AccountRegistry at genesis and never
 * touches it again, so this runs before the first portal and then stays put.
 *
 * It takes nothing from the protocol. Its inputs are the chain, a funded deployer, and — on an env whose
 * profile says `supplied` — the domain owner, which is an address we are handed rather than a key we hold.
 *
 * `publish-contracts` also owns the env's FPC beneficiary: it derives zkmoney's counterfactual ClaimFPC
 * from the seeded `resolver/claim-fpc-*` inputs and refuses if the constants that ClaimFPC's one-shot
 * `configure` binds have moved since. `--rotate-claim-fpc` is the deliberate override, and it strands the
 * live instance.
 *
 *   oxide resolver contracts --env <name> [--domain-owner 0x…] [--only <step>] [--force] [--verify]
 *                            [--rotate-claim-fpc]
 *
 * Steps: registry-contracts, publish-contracts. Needs admin creds (not the deploy role). Prerequisites: the infra
 * bootstrap, `deploy/secrets.sh`, then `deploy/contracts.sh`.
 */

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

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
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

runAsScript(import.meta.url, main);
