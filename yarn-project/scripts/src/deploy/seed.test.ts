import { profileFor } from '@oxide/deploy-lib/env_profile.js';

import { describe, expect, it } from '@jest/globals';

import type { SeedArgs } from './cli_args.js';
import { validateRelayerKey, validateSeedInputs } from './seed.js';

const sponsored = profileFor('dev');
const feeJuice = profileFor('prod');

function args(overrides: Partial<SeedArgs>): SeedArgs {
  return { version: 'v4', plan: false, force: false, ...overrides };
}

describe('validateSeedInputs (sponsored envs)', () => {
  it('accepts a valid node URL + sponsored FPC', () => {
    expect(
      validateSeedInputs(
        args({ aztecNodeUrl: 'https://node.example/', sponsoredFpc: '0x' + 'a'.repeat(64) }),
        sponsored,
      ),
    ).toEqual({
      aztecNodeUrl: 'https://node.example/',
      sponsoredFpc: '0x' + 'a'.repeat(64),
      feeJuiceAmount: undefined,
    });
  });

  it('requires both inputs', () => {
    expect(() => validateSeedInputs(args({ sponsoredFpc: '0x' + 'a'.repeat(64) }), sponsored)).toThrow(
      /aztec-node-url is required/,
    );
    expect(() => validateSeedInputs(args({ aztecNodeUrl: 'https://n/' }), sponsored)).toThrow(
      /sponsored-fpc is required/,
    );
  });

  it('rejects a non-http node URL', () => {
    expect(() =>
      validateSeedInputs(args({ aztecNodeUrl: 'ws://n/', sponsoredFpc: '0x' + 'a'.repeat(64) }), sponsored),
    ).toThrow(/http/);
  });

  it('rejects a malformed sponsored FPC', () => {
    expect(() => validateSeedInputs(args({ aztecNodeUrl: 'https://n/', sponsoredFpc: '0xdead' }), sponsored)).toThrow(
      /AztecAddress/,
    );
  });

  it('rejects a non-integer rollup-version pin', () => {
    expect(() =>
      validateSeedInputs(
        args({ aztecNodeUrl: 'https://n/', sponsoredFpc: '0x' + 'a'.repeat(64), rollupVersion: 'x' }),
        sponsored,
      ),
    ).toThrow(/non-negative integer/);
  });

  it('rejects --fee-juice-amount', () => {
    expect(() =>
      validateSeedInputs(
        args({ aztecNodeUrl: 'https://n/', sponsoredFpc: '0x' + 'a'.repeat(64), feeJuiceAmount: '100' }),
        sponsored,
      ),
    ).toThrow(/fee-juice-amount only applies/);
  });
});

describe('validateSeedInputs (fee-juice envs)', () => {
  it('accepts a node URL alone (prod happy path)', () => {
    expect(validateSeedInputs(args({ aztecNodeUrl: 'https://node.example/' }), feeJuice)).toEqual({
      aztecNodeUrl: 'https://node.example/',
      sponsoredFpc: undefined,
      feeJuiceAmount: undefined,
    });
  });

  it('accepts an explicit bridge amount', () => {
    expect(
      validateSeedInputs(args({ aztecNodeUrl: 'https://n/', feeJuiceAmount: '100000000000000000000' }), feeJuice),
    ).toMatchObject({ feeJuiceAmount: '100000000000000000000' });
  });

  it('rejects a malformed bridge amount', () => {
    expect(() => validateSeedInputs(args({ aztecNodeUrl: 'https://n/', feeJuiceAmount: '1e18' }), feeJuice)).toThrow(
      /non-negative integer/,
    );
  });

  it('rejects --sponsored-fpc', () => {
    expect(() =>
      validateSeedInputs(args({ aztecNodeUrl: 'https://n/', sponsoredFpc: '0x' + 'a'.repeat(64) }), feeJuice),
    ).toThrow(/sponsored-fpc does not apply/);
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
