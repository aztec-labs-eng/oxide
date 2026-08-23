import { SEED_INPUT_KEYS } from '@oxide/deploy-lib/state.js';

import { type SeedArgs, parseSeedArgs } from './cli_args.js';
import { withProtocolVersionState } from './guards.js';

export function validateSeedInputs(a: SeedArgs): { feeJuiceAmount?: string } {
  if (a.aztecNodeUrl) {
    throw new Error('--aztec-node-url is env-scoped: oxide resolver seed --env <e> --aztec-node-url <url>.');
  }
  if (a.feeJuiceAmount !== undefined && !/^[0-9]+$/.test(a.feeJuiceAmount)) {
    throw new Error('--fee-juice-amount must be a non-negative integer (base units).');
  }
  if (a.rollupVersion !== undefined && !/^[0-9]+$/.test(a.rollupVersion)) {
    throw new Error('--rollup-version must be a non-negative integer.');
  }
  return { feeJuiceAmount: a.feeJuiceAmount };
}

export async function seed(args: readonly string[]): Promise<void> {
  const a = parseSeedArgs(args);
  const state = await withProtocolVersionState(args, {
    version: a.version,
    banner: env => `oxide protocol seed: env=${env} version=${a.version}`,
  });

  const rvParam = state.versionParam(SEED_INPUT_KEYS.rollupVersion);
  const fjParam = state.versionParam(SEED_INPUT_KEYS.feeJuiceBridgeAmount);

  const existing = await state.seedInputs();
  if (existing.rollupVersion && !a.force) {
    console.log(`Version '${a.version}' inputs are already seeded — left untouched (--force to re-seed).`);
    console.log(`  ${rvParam} = ${existing.rollupVersion}`);
    return;
  }

  const valid = validateSeedInputs(a);

  if (a.plan) {
    console.log('\n--plan: would write');
    if (valid.feeJuiceAmount) {
      console.log(`  ${fjParam} = ${valid.feeJuiceAmount}`);
    }
    if (a.rollupVersion) {
      console.log(`  ${rvParam} = ${a.rollupVersion}`);
    }
    console.log('No SSM writes.');
    return;
  }

  await state.writeSeedInputs({ rollupVersion: a.rollupVersion, feeJuiceBridgeAmount: valid.feeJuiceAmount });

  console.log(`\nSeeded version '${a.version}' for '${state.env}'.`);
  if (valid.feeJuiceAmount) {
    console.log(`  ${fjParam} = ${valid.feeJuiceAmount}`);
  }
  if (a.rollupVersion) {
    console.log(`  ${rvParam} = ${a.rollupVersion} (pin)`);
  }
  console.log(`\nNext: oxide protocol deploy --env ${state.env} --version ${a.version}`);
}
