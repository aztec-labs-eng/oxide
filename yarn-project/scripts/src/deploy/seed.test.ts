import { describe, expect, it } from '@jest/globals';

import type { SeedArgs } from './cli_args.js';
import { validateRelayerKey, validateSeedInputs } from './seed.js';

function args(overrides: Partial<SeedArgs>): SeedArgs {
  return { version: 'v4', plan: false, force: false, ...overrides };
}

describe('validateSeedInputs', () => {
  it('accepts a valid node URL + sponsored FPC', () => {
    expect(
      validateSeedInputs(args({ aztecNodeUrl: 'https://node.example/', sponsoredFpc: '0x' + 'a'.repeat(64) })),
    ).toEqual({ aztecNodeUrl: 'https://node.example/', sponsoredFpc: '0x' + 'a'.repeat(64) });
  });

  it('requires both inputs', () => {
    expect(() => validateSeedInputs(args({ sponsoredFpc: '0x' + 'a'.repeat(64) }))).toThrow(
      /aztec-node-url is required/,
    );
    expect(() => validateSeedInputs(args({ aztecNodeUrl: 'https://n/' }))).toThrow(/sponsored-fpc is required/);
  });

  it('rejects a non-http node URL', () => {
    expect(() => validateSeedInputs(args({ aztecNodeUrl: 'ws://n/', sponsoredFpc: '0x' + 'a'.repeat(64) }))).toThrow(
      /http/,
    );
  });

  it('rejects a malformed sponsored FPC', () => {
    expect(() => validateSeedInputs(args({ aztecNodeUrl: 'https://n/', sponsoredFpc: '0xdead' }))).toThrow(
      /AztecAddress/,
    );
  });

  it('rejects a non-integer rollup-version pin', () => {
    expect(() =>
      validateSeedInputs(args({ aztecNodeUrl: 'https://n/', sponsoredFpc: '0x' + 'a'.repeat(64), rollupVersion: 'x' })),
    ).toThrow(/non-negative integer/);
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
