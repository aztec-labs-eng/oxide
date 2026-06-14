import { parseEnvFlag } from '../lib/aws_env.js';
import { SEED_INPUT_KEYS, VersionState } from '../lib/state.js';
import { type SeedArgs, parseSeedArgs } from './cli_args.js';
import { accountGuard } from './guards.js';

/**
 * Seed the one-time per-version inputs into SSM, before that version's first deploy. These are the
 * only values a deploy can't discover for itself:
 *
 *   /oxide/<env>/versions/<version>/aztec-node-url         the version's Aztec L2 node RPC
 *   /oxide/<env>/versions/<version>/sponsored-fpc-address  the sponsored FPC for it
 *   /oxide/<env>/versions/<version>/rollup-version         optional drift pin
 *
 * The rollup-version pin is optional: when set, the deploy refuses to proceed if the live node
 * reports a different version (a testnet reset silently breaks the domain separator the L2 token +
 * portal-init bake in). Leave it unset on dev to track live.
 *
 * Idempotent on the two required inputs: re-running once they exist is a no-op unless `--force`.
 */
export function validateSeedInputs(a: SeedArgs): { aztecNodeUrl: string; sponsoredFpc: string } {
  if (!a.aztecNodeUrl) {
    throw new Error('--aztec-node-url is required.');
  }
  if (!a.sponsoredFpc) {
    throw new Error('--sponsored-fpc is required.');
  }
  if (!/^https?:\/\//.test(a.aztecNodeUrl)) {
    throw new Error('--aztec-node-url must be an http(s) URL.');
  }
  if (!/^0x[0-9a-f]{64}$/i.test(a.sponsoredFpc)) {
    throw new Error('--sponsored-fpc must be a 32-byte 0x AztecAddress (L2 contract address).');
  }
  if (a.rollupVersion !== undefined && !/^[0-9]+$/.test(a.rollupVersion)) {
    throw new Error('--rollup-version must be a non-negative integer.');
  }
  return { aztecNodeUrl: a.aztecNodeUrl, sponsoredFpc: a.sponsoredFpc };
}

export async function seed(args: readonly string[]): Promise<void> {
  const a = parseSeedArgs(args);
  const env = parseEnvFlag(args);
  const state = VersionState.forEnv(env, a.version);
  process.stderr.write(`\noxide seed-version: env=${state.env} version=${a.version}\n`);
  await accountGuard(state);

  const nodeParam = state.versionParam(SEED_INPUT_KEYS.aztecNodeUrl);
  const fpcParam = state.versionParam(SEED_INPUT_KEYS.sponsoredFpc);
  const rvParam = state.versionParam(SEED_INPUT_KEYS.rollupVersion);

  const existing = await state.seedInputs();
  if (existing.aztecNodeUrl && existing.sponsoredFpc && !a.force) {
    console.log(`Version '${a.version}' is already seeded — nothing to do.`);
    console.log(`  ${nodeParam} = ${existing.aztecNodeUrl}`);
    console.log(`  ${fpcParam} = ${existing.sponsoredFpc}`);
    console.log('Re-seed with --force.');
    return;
  }

  const valid = validateSeedInputs(a);

  if (a.plan) {
    console.log('\n--plan: would write');
    console.log(`  ${nodeParam} = ${valid.aztecNodeUrl}`);
    console.log(`  ${fpcParam} = ${valid.sponsoredFpc}`);
    if (a.rollupVersion) {
      console.log(`  ${rvParam} = ${a.rollupVersion}`);
    }
    console.log('No SSM writes.');
    return;
  }

  await state.writeSeedInputs({
    aztecNodeUrl: valid.aztecNodeUrl,
    sponsoredFpc: valid.sponsoredFpc,
    rollupVersion: a.rollupVersion,
  });

  console.log(`\nSeeded version '${a.version}' for '${state.env}'.`);
  console.log(`  ${nodeParam} = ${valid.aztecNodeUrl}`);
  console.log(`  ${fpcParam} = ${valid.sponsoredFpc}`);
  if (a.rollupVersion) {
    console.log(`  ${rvParam} = ${a.rollupVersion} (pin)`);
  }
  console.log(`\nNext: deploy/deploy --version ${a.version}`);
}
