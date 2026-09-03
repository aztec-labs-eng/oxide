import { describe, expect, it } from '@jest/globals';

import type { SeedArgs } from './cli_args.js';
import { validateClaimFpcInputs, validateRelayerKey, validateSeedInputs, validateSwapEscrowFactory } from './seed.js';

function args(overrides: Partial<SeedArgs>): SeedArgs {
  return { version: 'v4', plan: false, force: false, ...overrides };
}

describe('validateSeedInputs', () => {
  it('accepts a node URL alone (the happy path on every env)', () => {
    expect(validateSeedInputs(args({ aztecNodeUrl: 'https://node.example/' }))).toEqual({
      aztecNodeUrl: 'https://node.example/',
      feeJuiceAmount: undefined,
    });
  });

  it('requires a node URL', () => {
    expect(() => validateSeedInputs(args({}))).toThrow(/aztec-node-url is required/);
  });

  it('rejects a non-http node URL', () => {
    expect(() => validateSeedInputs(args({ aztecNodeUrl: 'ws://n/' }))).toThrow(/http/);
  });

  it('accepts an explicit bridge amount', () => {
    expect(
      validateSeedInputs(args({ aztecNodeUrl: 'https://n/', feeJuiceAmount: '100000000000000000000' })),
    ).toMatchObject({ feeJuiceAmount: '100000000000000000000' });
  });

  it('rejects a malformed bridge amount', () => {
    expect(() => validateSeedInputs(args({ aztecNodeUrl: 'https://n/', feeJuiceAmount: '1e18' }))).toThrow(
      /non-negative integer/,
    );
  });

  it('rejects a non-integer rollup-version pin', () => {
    expect(() => validateSeedInputs(args({ aztecNodeUrl: 'https://n/', rollupVersion: 'x' }))).toThrow(
      /non-negative integer/,
    );
  });
});

describe('validateRelayerKey', () => {
  it('is a no-op without --relayer-key', () => {
    expect(validateRelayerKey(args({}))).toBeUndefined();
  });

  it('derives the signer address from a valid key', () => {
    // Well-known anvil #0 key → its published address.
    const key = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    expect(validateRelayerKey(args({ relayerKey: key }))).toEqual({
      key,
      address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    });
  });

  it('rejects a malformed key', () => {
    expect(() => validateRelayerKey(args({ relayerKey: '0xdead' }))).toThrow(/private key/);
  });
});

describe('validateClaimFpcInputs', () => {
  const full = { claimFpcClassId: '0x01', claimFpcPasswordHash: '0x02', claimFpcSalt: '0x03' };

  it('is a no-op without any --claim-fpc-* flag', () => {
    expect(validateClaimFpcInputs(args({}))).toBeUndefined();
  });

  it('accepts the three hex field elements', () => {
    expect(validateClaimFpcInputs(args(full))).toEqual({ classId: '0x01', passwordHash: '0x02', salt: '0x03' });
  });

  it('rejects a partial set', () => {
    expect(() => validateClaimFpcInputs(args({ claimFpcSalt: '0x03' }))).toThrow(/together/);
  });

  it('rejects a non-hex value', () => {
    expect(() => validateClaimFpcInputs(args({ ...full, claimFpcSalt: '3' }))).toThrow(/hex/);
  });
});

describe('validateSwapEscrowFactory', () => {
  const factory = `0x${'ab'.repeat(20)}`;

  it('is a no-op without --swap-escrow-factory', () => {
    expect(validateSwapEscrowFactory(args({}))).toBeUndefined();
  });

  it('accepts a 20-byte L1 address', () => {
    expect(validateSwapEscrowFactory(args({ swapEscrowFactory: factory }))).toBe(factory);
  });

  it('rejects a malformed address', () => {
    expect(() => validateSwapEscrowFactory(args({ swapEscrowFactory: '0xdead' }))).toThrow(/20-byte/);
  });

  it('rejects the zero address (the wallet treats it as not deployed)', () => {
    expect(() => validateSwapEscrowFactory(args({ swapEscrowFactory: `0x${'00'.repeat(20)}` }))).toThrow(
      /zero address/,
    );
  });
});
