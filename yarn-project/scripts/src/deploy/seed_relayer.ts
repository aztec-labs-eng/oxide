import { parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { SEED_INPUT_KEYS } from '@oxide/deploy-lib/state.js';

import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { requireVersionLabel } from './cli_args.js';
import { withProtocolVersionState } from './guards.js';

export function validateRelayerKey(key: string): { key: string; address: string } {
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('--relayer-key must be a 32-byte 0x-prefixed hex private key.');
  }
  return { key, address: privateKeyToAccount(key as `0x${string}`).address };
}

export function generateRelayerKey(): { key: string; address: string } {
  const key = generatePrivateKey();
  return { key, address: privateKeyToAccount(key).address };
}

export async function seedRelayer(args: readonly string[]): Promise<void> {
  const version = requireVersionLabel(parseStringFlag(args, 'version') ?? '');
  const plan = args.includes('--plan');
  const force = args.includes('--force');
  const suppliedKey = parseStringFlag(args, 'relayer-key');
  const supplied = suppliedKey ? validateRelayerKey(suppliedKey) : undefined;

  const state = await withProtocolVersionState(args, {
    version,
    banner: env => `oxide relayer seed: env=${env} version=${version}`,
  });

  const profile = profileFor(state.env);
  if (!profile.requiresRelayer) {
    throw new Error(`'${profile.env}' runs no first-party relayer — nothing to seed.`);
  }

  const keyParam = state.relayerVersionParam(SEED_INPUT_KEYS.relayerKey);
  const addressParam = state.relayerVersionParam(SEED_INPUT_KEYS.relayerAddress);
  const existing = await state.getRelayerAddress();
  if (existing) {
    const same = supplied !== undefined && existing.toLowerCase() === supplied.address.toLowerCase();
    if (same || (!supplied && !force)) {
      console.log(`Relayer ${existing} already seeded for '${version}' — no change.`);
      return;
    }
    if (!force) {
      throw new Error(`relayer key already seeded (address ${existing}) — rotate with --force.`);
    }
    console.error(`Rotating the relayer for '${version}' off ${existing}.`);
  }

  if (plan) {
    console.log('\n--plan: would write');
    console.log(`  ${keyParam} = (SecureString${supplied ? '' : ', generated here'})`);
    console.log(`  ${addressParam} = ${supplied ? supplied.address : '(the address the generated key derives)'}`);
    return;
  }

  const relayer = supplied ?? generateRelayerKey();
  await state.writeRelayerKey(relayer.key, relayer.address);
  console.log(`\nSeeded the relayer for '${version}' on '${state.env}'.`);
  console.log(`  ${addressParam} = ${relayer.address}  <- fund this on L1`);
}
