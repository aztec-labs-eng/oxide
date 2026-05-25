import { describe, expect, it } from '@jest/globals';

import type { SeedArgs } from './cli_args.js';
import { validateSeedInputs } from './seed.js';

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
