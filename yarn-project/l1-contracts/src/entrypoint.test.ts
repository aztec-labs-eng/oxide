import { describe, expect, test } from '@jest/globals';

import { buildUserOp, packU128LimbsToBytes32, requiredPrefund, unpackBytes32ToU128Limbs } from './entrypoint.js';

describe('unpackBytes32ToU128Limbs', () => {
  test('inverts packU128LimbsToBytes32', () => {
    const high = 2n ** 128n - 1n;
    const low = 123_456n;
    expect(unpackBytes32ToU128Limbs(packU128LimbsToBytes32(high, low))).toEqual([high, low]);
  });
});

describe('requiredPrefund', () => {
  test('charges the verification, call, and pre-verification gas at the max fee, not the priority fee', () => {
    const op = buildUserOp({
      sender: '0x1111111111111111111111111111111111111111',
      nonce: 0n,
      callData: '0x',
      gas: {
        verificationGasLimit: 100n,
        callGasLimit: 20n,
        preVerificationGas: 3n,
        maxFeePerGas: 7n,
        maxPriorityFeePerGas: 1_000n,
      },
    });
    expect(requiredPrefund(op)).toBe((100n + 20n + 3n) * 7n);
  });
});
