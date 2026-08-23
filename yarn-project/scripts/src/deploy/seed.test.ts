import { describe, expect, it } from '@jest/globals';

import { privateKeyToAccount } from 'viem/accounts';

import type { SeedArgs } from './cli_args.js';
import { validateFpcBeneficiary, validateSeedInputs } from './seed.js';
import { generateRelayerKey, validateRelayerKey } from './seed_relayer.js';

function args(overrides: Partial<SeedArgs>): SeedArgs {
  return { version: 'v4', plan: false, force: false, ...overrides };
}

describe('validateSeedInputs', () => {
  it('accepts an empty seed (a version needs nothing of its own on the happy path)', () => {
    expect(validateSeedInputs(args({}))).toEqual({ feeJuiceAmount: undefined });
  });

  // The node moved to the env, so a version passing one is a stale command, not a valid override.
  it('rejects a node URL and says where it went', () => {
    expect(() => validateSeedInputs(args({ aztecNodeUrl: 'https://node.example/' }))).toThrow(
      /aztec-node-url is env-scoped/,
    );
  });

  it('accepts an explicit bridge amount', () => {
    expect(validateSeedInputs(args({ feeJuiceAmount: '100000000000000000000' }))).toMatchObject({
      feeJuiceAmount: '100000000000000000000',
    });
  });

  it('rejects a malformed bridge amount', () => {
    expect(() => validateSeedInputs(args({ feeJuiceAmount: '1e18' }))).toThrow(/non-negative integer/);
  });

  it('rejects a non-integer rollup-version pin', () => {
    expect(() => validateSeedInputs(args({ rollupVersion: 'x' }))).toThrow(/non-negative integer/);
  });
});

describe('generateRelayerKey', () => {
  // The signer is gas-only and its address is published to fund, so generating it is what keeps a walk
  // from stopping here — and a fresh key per version is what keeps two live relayers off one nonce space.
  it('generates a distinct 32-byte signer each time, with the matching address', () => {
    const first = generateRelayerKey();
    const second = generateRelayerKey();
    expect(first.key).toMatch(/^0x[0-9a-f]{64}$/);
    expect(first.key).not.toBe(second.key);
    expect(first.address).toBe(privateKeyToAccount(first.key as `0x${string}`).address);
  });
});

describe('validateRelayerKey', () => {
  it('derives the signer address from a valid key', () => {
    // Well-known anvil #0 key → its published address.
    const key = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    expect(validateRelayerKey(key)).toEqual({
      key,
      address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    });
  });

  it('rejects a malformed key', () => {
    expect(() => validateRelayerKey('0xdead')).toThrow(/private key/);
  });
});

describe('validateFpcBeneficiary', () => {
  it('is a no-op without --fpc-beneficiary', () => {
    expect(validateFpcBeneficiary(args({}))).toBeUndefined();
  });

  it('accepts a bytes32 value', () => {
    const value = `0x${'11'.repeat(32)}`;
    expect(validateFpcBeneficiary(args({ fpcBeneficiary: value }))).toBe(value);
  });

  it('rejects a malformed value', () => {
    expect(() => validateFpcBeneficiary(args({ fpcBeneficiary: '0x1234' }))).toThrow(/bytes32/);
  });
});
