import { describe, expect, it } from '@jest/globals';

import type { DesiredEnvironment } from './spec.js';
import { predictTeeRegistry } from './tee_registry.js';

const address = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const SPEC = {
  environment: 'staging',
  l1: {
    certManager: { address: address(0x5a6b) },
    nitroValidator: { address: address(0x3edb) },
    aztecRegistry: { address: address(0xa0bf) },
  },
} as unknown as DesiredEnvironment;
const PCR0 = 'ab'.repeat(48);

describe('predictTeeRegistry', () => {
  it('is shared by labels with the same measurement and rollup version', () => {
    expect(predictTeeRegistry(SPEC, '1', PCR0)).toEqual(predictTeeRegistry(SPEC, '1', PCR0));
  });

  it('moves with the measurement, the rollup version and the environment', () => {
    const base = predictTeeRegistry(SPEC, '1', PCR0).address;
    expect(predictTeeRegistry(SPEC, '1', 'cd'.repeat(48)).address).not.toBe(base);
    expect(predictTeeRegistry(SPEC, '2', PCR0).address).not.toBe(base);
    expect(predictTeeRegistry({ ...SPEC, environment: 'dev' }, '1', PCR0).address).not.toBe(base);
  });
});
