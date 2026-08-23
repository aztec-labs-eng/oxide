import { parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { SEED_INPUT_KEYS } from '@oxide/deploy-lib/state.js';

import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { requireVersionLabel } from './cli_args.js';
import { withVersionState } from './guards.js';

/**
 * Seed a version's relayer L1 signer — the one per-version input the resolver unit owns:
 *
 *   /oxide/<env>/relayer/versions/<version>/relayer-key      SecureString, generated here unless supplied
 *   /oxide/<env>/relayer/versions/<version>/relayer-address  derived; published in the manifest so
 *                                                            operators can fund it
 *
 * It lives here rather than in the protocol seed because the relayer is an app service: a version can
 * be deployed, smoke-tested and published without one, and envs that run no first-party relayer
 * never seed one at all.
 *
 *   oxide relayer seed --env <name> --version v4 [--relayer-key 0x…] [--plan] [--force]
 *
 * With no `--relayer-key` it generates one, which is what keeps this off the list of things a walk stops
 * for: the signer's blast radius is gas, its address is published to fund, and `relayer apply` treats an
 * unfunded signer as advisory — the relayer idles until the address has ETH. Supply a key to import one
 * that is already funded. Re-seeding the key already in place is a no-op; replacing it rotates a
 * (probably funded) signer and needs --force.
 */
export function validateRelayerKey(key: string): { key: string; address: string } {
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('--relayer-key must be a 32-byte 0x-prefixed hex private key.');
  }
  return { key, address: privateKeyToAccount(key as `0x${string}`).address };
}

/** A fresh signer for a version that has none. Per-version by construction: two live relayers sharing one
 *  key would share a nonce space and collide on every broadcast. */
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

  const state = await withVersionState(args, {
    version,
    banner: env => `oxide seed-relayer: env=${env} version=${version}`,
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
    // A re-run with no key is idempotent, not a rotation: generating one here would replace a signer that
    // is probably funded. Rotating — onto a supplied key or a fresh one — is what --force asks for.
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
