import { SEED_INPUT_KEYS } from '@oxide/deploy-lib/state.js';

import { type SeedArgs, parseSeedArgs } from './cli_args.js';
import { withVersionState } from './guards.js';

/**
 * Seed the one-time per-version protocol inputs into SSM, before that version's first deploy. These are
 * the only values a deploy can't discover for itself:
 *
 *   /oxide/<env>/versions/<version>/aztec-node-url          the version's Aztec L2 node RPC
 *   /oxide/<env>/versions/<version>/fee-juice-bridge-amount optional L1→L2 fee-juice bridge sizing
 *   /oxide/<env>/versions/<version>/rollup-version          optional drift pin
 *   /oxide/<env>/versions/<version>/fpc-beneficiary         bytes32 L2 address the version's FPCFunder
 *                                                           deposits fee juice to; portal-contracts requires it
 *
 * The rollup-version pin is optional: when set, the deploy refuses to proceed if the live node
 * reports a different version (a testnet reset silently breaks the domain separator the L2 token +
 * portal-init bake in). Leave it unset on dev to track live; pin it on prod.
 *
 * The relayer key is NOT here — the relayer is a deployable of its own, so `oxide relayer seed` owns it.
 *
 * Idempotent on the required inputs: re-running once they exist is a no-op unless `--force`. The FPC
 * beneficiary can be added to an already-seeded version by re-running with just `--fpc-beneficiary`;
 * replacing an existing one requires `--force`.
 */
export function validateSeedInputs(a: SeedArgs): { aztecNodeUrl: string; feeJuiceAmount?: string } {
  if (!a.aztecNodeUrl) {
    throw new Error('--aztec-node-url is required.');
  }
  if (!/^https?:\/\//.test(a.aztecNodeUrl)) {
    throw new Error('--aztec-node-url must be an http(s) URL.');
  }
  if (a.feeJuiceAmount !== undefined && !/^[0-9]+$/.test(a.feeJuiceAmount)) {
    throw new Error('--fee-juice-amount must be a non-negative integer (base units).');
  }
  if (a.rollupVersion !== undefined && !/^[0-9]+$/.test(a.rollupVersion)) {
    throw new Error('--rollup-version must be a non-negative integer.');
  }
  return { aztecNodeUrl: a.aztecNodeUrl, feeJuiceAmount: a.feeJuiceAmount };
}

export function validateFpcBeneficiary(a: SeedArgs): string | undefined {
  if (!a.fpcBeneficiary) {
    return undefined;
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.fpcBeneficiary)) {
    throw new Error('--fpc-beneficiary must be a bytes32 0x-prefixed hex L2 address.');
  }
  return a.fpcBeneficiary;
}

export async function seed(args: readonly string[]): Promise<void> {
  const a = parseSeedArgs(args);
  const state = await withVersionState(args, {
    version: a.version,
    banner: env => `oxide seed-version: env=${env} version=${a.version}`,
  });

  const nodeParam = state.versionParam(SEED_INPUT_KEYS.aztecNodeUrl);
  const rvParam = state.versionParam(SEED_INPUT_KEYS.rollupVersion);
  const fjParam = state.versionParam(SEED_INPUT_KEYS.feeJuiceBridgeAmount);
  const fpcParam = state.versionParam(SEED_INPUT_KEYS.fpcBeneficiary);

  let fpcBeneficiary = validateFpcBeneficiary(a);
  const [existing, existingFpcBeneficiary] = await Promise.all([state.seedInputs(), state.getFpcBeneficiary()]);

  // Re-seeding the same beneficiary is a no-op; replacing one must be explicit.
  if (fpcBeneficiary && existingFpcBeneficiary) {
    if (fpcBeneficiary.toLowerCase() === existingFpcBeneficiary.toLowerCase()) {
      fpcBeneficiary = undefined;
    } else if (!a.force) {
      throw new Error(`FPC beneficiary already seeded (${existingFpcBeneficiary}) — replace with --force.`);
    }
  }

  // Base inputs already seeded: leave them untouched, but still allow adding the FPC beneficiary.
  if (existing.aztecNodeUrl && !a.force) {
    console.log(`Version '${a.version}' base inputs are already seeded — left untouched (--force to re-seed).`);
    console.log(`  ${nodeParam} = ${existing.aztecNodeUrl}`);
    if (!fpcBeneficiary) {
      reportFpcBeneficiaryStatus(fpcParam, existingFpcBeneficiary);
      return;
    }
    if (a.plan) {
      console.log('\n--plan: would write');
      console.log(`  ${fpcParam} = ${fpcBeneficiary}`);
      return;
    }
    await state.writeFpcBeneficiary(fpcBeneficiary);
    console.log(`  ${fpcParam} = ${fpcBeneficiary}`);
    return;
  }

  const valid = validateSeedInputs(a);

  if (a.plan) {
    console.log('\n--plan: would write');
    console.log(`  ${nodeParam} = ${valid.aztecNodeUrl}`);
    if (valid.feeJuiceAmount) {
      console.log(`  ${fjParam} = ${valid.feeJuiceAmount}`);
    }
    if (a.rollupVersion) {
      console.log(`  ${rvParam} = ${a.rollupVersion}`);
    }
    if (fpcBeneficiary) {
      console.log(`  ${fpcParam} = ${fpcBeneficiary}`);
    }
    console.log('No SSM writes.');
    return;
  }

  await state.writeSeedInputs({
    aztecNodeUrl: valid.aztecNodeUrl,
    rollupVersion: a.rollupVersion,
    feeJuiceBridgeAmount: valid.feeJuiceAmount,
  });
  if (fpcBeneficiary) {
    await state.writeFpcBeneficiary(fpcBeneficiary);
  }

  console.log(`\nSeeded version '${a.version}' for '${state.env}'.`);
  console.log(`  ${nodeParam} = ${valid.aztecNodeUrl}`);
  if (valid.feeJuiceAmount) {
    console.log(`  ${fjParam} = ${valid.feeJuiceAmount}`);
  }
  if (a.rollupVersion) {
    console.log(`  ${rvParam} = ${a.rollupVersion} (pin)`);
  }
  if (fpcBeneficiary) {
    console.log(`  ${fpcParam} = ${fpcBeneficiary}`);
  } else {
    reportFpcBeneficiaryStatus(fpcParam, existingFpcBeneficiary);
  }
  console.log(`\nNext: oxide version deploy --env ${state.env} --version ${a.version}`);
}

function reportFpcBeneficiaryStatus(fpcParam: string, existing: string | undefined): void {
  if (existing) {
    console.log(`  ${fpcParam} = ${existing}`);
  } else {
    console.log('No FPC beneficiary seeded — portal-contracts requires one (re-run with --fpc-beneficiary).');
  }
}
