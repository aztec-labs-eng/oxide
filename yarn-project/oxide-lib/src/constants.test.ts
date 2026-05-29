// Asserts the hardcoded BRIDGE_CONSTANT_SECRET_HASH was hand-rolled correctly.
// We hardcode the hash so consumers can read it as a sync constant; this guards
// against silent drift from `computeSecretHash(BRIDGE_CONSTANT_SECRET)`.
import { computeSecretHash } from '@aztec/stdlib/hash';

import { describe, expect, it } from '@jest/globals';

import { BRIDGE_CONSTANT_SECRET, BRIDGE_CONSTANT_SECRET_HASH } from './constants.js';

describe('BRIDGE_CONSTANT_SECRET_HASH', () => {
  it('equals computeSecretHash(BRIDGE_CONSTANT_SECRET)', async () => {
    const computed = await computeSecretHash(BRIDGE_CONSTANT_SECRET);
    expect(computed.equals(BRIDGE_CONSTANT_SECRET_HASH)).toBe(true);
  });
});
