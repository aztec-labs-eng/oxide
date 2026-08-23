import { SEED_INPUT_KEYS } from '@oxide/deploy-lib/state.js';

import { type SeedArgs, parseSeedArgs } from './cli_args.js';
import { withVersionState } from './guards.js';

/**
 * Seed the one-time per-version protocol inputs into SSM, before that version's first deploy. These are
 * the only values a deploy can't discover for itself:
 *
 *   /oxide/<env>/versions/<version>/fee-juice-bridge-amount optional L1→L2 fee-juice bridge sizing
 *   /oxide/<env>/versions/<version>/rollup-version          optional drift pin
 *
 * The rollup-version pin is optional: when set, the deploy refuses to proceed if the live node
 * reports a different version (a testnet reset silently breaks the domain separator the L2 token +
 * portal-init bake in). Leave it unset on dev to track live; pin it on prod.
 *
 * The relayer key is NOT here — the relayer is a deployable of its own, so `oxide relayer seed` owns it.
 * Nor is the FPC beneficiary: it is env-level and derived by `resolver contracts`, so a version reads it
 * rather than carrying one.
 *
 * Idempotent: re-running once the inputs exist is a no-op unless `--force`.
 */
export function validateSeedInputs(a: SeedArgs): { feeJuiceAmount?: string } {
  // The Aztec node is env-scoped now (`oxide resolver contracts --aztec-node-url`), so a version seeds only
  // what actually differs between two releases against it.
  if (a.aztecNodeUrl) {
    throw new Error('--aztec-node-url is env-scoped: oxide resolver contracts --env <e> --aztec-node-url <url>.');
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
  const state = await withVersionState(args, {
    version: a.version,
    banner: env => `oxide seed-version: env=${env} version=${a.version}`,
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
  console.log(`\nNext: oxide version deploy --env ${state.env} --version ${a.version}`);
}
