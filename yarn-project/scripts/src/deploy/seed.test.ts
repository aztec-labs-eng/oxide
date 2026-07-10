import { describe, expect, it } from '@jest/globals';

import type { SeedArgs } from './cli_args.js';
import { validateRelayerKey, validateSeedInputs } from './seed.js';

const FEED = '0x694AA1769357215DE4FAC081bf1f309aDC325306';

function args(overrides: Partial<SeedArgs>): SeedArgs {
  return { version: 'v4', plan: false, force: false, ...overrides };
}

function validArgs(overrides: Partial<SeedArgs> = {}): SeedArgs {
  return args({
    aztecNodeUrl: 'https://node.example/',
    sponsoredFpc: '0x' + 'a'.repeat(64),
    priceFeed: FEED,
    ...overrides,
  });
}

describe('validateSeedInputs', () => {
  it('accepts a valid node URL + sponsored FPC + price feed', () => {
    expect(validateSeedInputs(validArgs())).toEqual({
      aztecNodeUrl: 'https://node.example/',
      sponsoredFpc: '0x' + 'a'.repeat(64),
      priceFeed: FEED,
    });
  });

  it('requires all three inputs', () => {
    expect(() => validateSeedInputs(validArgs({ aztecNodeUrl: undefined }))).toThrow(/aztec-node-url is required/);
    expect(() => validateSeedInputs(validArgs({ sponsoredFpc: undefined }))).toThrow(/sponsored-fpc is required/);
    expect(() => validateSeedInputs(validArgs({ priceFeed: undefined }))).toThrow(/price-feed is required/);
  });

  it('rejects a non-http node URL', () => {
    expect(() => validateSeedInputs(validArgs({ aztecNodeUrl: 'ws://n/' }))).toThrow(/http/);
  });

  it('rejects a malformed sponsored FPC', () => {
    expect(() => validateSeedInputs(validArgs({ sponsoredFpc: '0xdead' }))).toThrow(/AztecAddress/);
  });

  it('rejects a malformed price feed', () => {
    expect(() => validateSeedInputs(validArgs({ priceFeed: '0xdead' }))).toThrow(/20-byte/);
  });

  it('rejects a non-integer rollup-version pin', () => {
    expect(() => validateSeedInputs(validArgs({ rollupVersion: 'x' }))).toThrow(/non-negative integer/);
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
