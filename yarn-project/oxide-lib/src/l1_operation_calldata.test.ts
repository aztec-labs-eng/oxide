import { describe, expect, it } from '@jest/globals';

import {
  L1_OPERATION_BROADCAST_TIERS,
  L1_OPERATION_CALLDATA_BYTES_PER_FIELD,
  MAX_L1_OPERATION_CALLDATA_BYTES,
  decodeL1OperationCalldata,
  encodeL1OperationCalldata,
} from './l1_operation_calldata.js';

const [TIER_16K, TIER_32K, , TIER_128K] = L1_OPERATION_BROADCAST_TIERS;

function patterned(len: number): Buffer {
  const calldata = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    calldata[i] = (i * 7 + 1) % 256;
  }
  return calldata;
}

describe('l1 operation calldata codec', () => {
  it.each([0, 1, 30, 31, 32, 100, 20_000, 40_000, 70_000, MAX_L1_OPERATION_CALLDATA_BYTES])(
    'round-trips %i bytes',
    len => {
      const calldata = patterned(len);
      const { tier, bytesLen, fields } = encodeL1OperationCalldata(calldata);
      expect(bytesLen).toBe(len);
      expect(fields.length).toBe(tier.fields);
      expect(decodeL1OperationCalldata(bytesLen, fields).equals(calldata)).toBe(true);
    },
  );

  it('dispatches to the smallest tier that fits', () => {
    const capacity16k = TIER_16K.fields * L1_OPERATION_CALLDATA_BYTES_PER_FIELD;
    expect(encodeL1OperationCalldata(Buffer.alloc(0)).tier).toBe(TIER_16K);
    expect(encodeL1OperationCalldata(Buffer.alloc(capacity16k)).tier).toBe(TIER_16K);
    expect(encodeL1OperationCalldata(Buffer.alloc(capacity16k + 1)).tier).toBe(TIER_32K);
    expect(encodeL1OperationCalldata(Buffer.alloc(MAX_L1_OPERATION_CALLDATA_BYTES)).tier).toBe(TIER_128K);
  });

  it('round-trips through unpadded fields', () => {
    const calldata = Buffer.from('deadbeef00c0ffee', 'hex');
    const { bytesLen, fields } = encodeL1OperationCalldata(calldata);
    expect(decodeL1OperationCalldata(bytesLen, fields.slice(0, 1)).equals(calldata)).toBe(true);
  });

  it('rejects oversized calldata', () => {
    expect(() => encodeL1OperationCalldata(Buffer.alloc(MAX_L1_OPERATION_CALLDATA_BYTES + 1))).toThrow(/max/);
    expect(() => decodeL1OperationCalldata(MAX_L1_OPERATION_CALLDATA_BYTES + 1, [])).toThrow(/max/);
  });

  it('rejects a byte length longer than the provided fields', () => {
    expect(() => decodeL1OperationCalldata(32, encodeL1OperationCalldata(Buffer.alloc(1)).fields.slice(0, 1))).toThrow(
      /needs/,
    );
  });
});
