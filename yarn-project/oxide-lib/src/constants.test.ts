// Asserts the hardcoded PORTAL_CONSTANT_SECRET_HASH was hand-rolled correctly.
// We hardcode the hash so consumers can read it as a sync constant; this guards
// against silent drift from `computeSecretHash(PORTAL_CONSTANT_SECRET)`.
import { computeSecretHash } from '@aztec/stdlib/hash';

import { describe, expect, it } from '@jest/globals';

import { PORTAL_CONSTANT_SECRET, PORTAL_CONSTANT_SECRET_HASH } from './constants.js';

describe('PORTAL_CONSTANT_SECRET_HASH', () => {
  it('equals computeSecretHash(PORTAL_CONSTANT_SECRET)', async () => {
    const computed = await computeSecretHash(PORTAL_CONSTANT_SECRET);
    expect(computed.equals(PORTAL_CONSTANT_SECRET_HASH)).toBe(true);
  });
});
