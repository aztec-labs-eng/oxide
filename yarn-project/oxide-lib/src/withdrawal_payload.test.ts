import { Fr } from '@aztec/aztec.js/fields';

import { describe, expect, it } from '@jest/globals';

import {
  MAX_WITHDRAWAL_PAYLOAD_BYTES,
  RAW_USER_PAYLOAD,
  WITHDRAWAL_PAYLOAD_BROADCAST_TIERS,
  decodeWithdrawalPayload,
  encodeWithdrawalPayload,
} from './withdrawal_payload.js';

const [TIER_1K, TIER_16K] = WITHDRAWAL_PAYLOAD_BROADCAST_TIERS;

function patterned(length: number): Buffer {
  const payload = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    payload[i] = (i * 17 + 3) % 256;
  }
  return payload;
}

describe('withdrawal payload codec', () => {
  it.each([0, 1, 30, 31, 32, TIER_1K.maxBytes, MAX_WITHDRAWAL_PAYLOAD_BYTES])('round-trips %i bytes', length => {
    const payload = patterned(length);
    const encoded = encodeWithdrawalPayload(payload);
    const decoded = decodeWithdrawalPayload(encoded.payloadType, encoded.bytesLen, encoded.fields);

    expect(decoded.payload.equals(payload)).toBe(true);
    expect(decoded.userPayloadHash.equals(encoded.userPayloadHash)).toBe(true);
  });

  it('selects the smallest broadcast tier', () => {
    expect(encodeWithdrawalPayload(Buffer.alloc(0)).tier).toBe(TIER_1K);
    expect(encodeWithdrawalPayload(Buffer.alloc(TIER_1K.maxBytes)).tier).toBe(TIER_1K);
    expect(encodeWithdrawalPayload(Buffer.alloc(TIER_1K.maxBytes + 1)).tier).toBe(TIER_16K);
  });

  it('preserves the raw user payload type', () => {
    expect(encodeWithdrawalPayload(Buffer.from('deadbeef', 'hex')).payloadType).toBe(RAW_USER_PAYLOAD);
  });

  it('rejects an oversized payload', () => {
    expect(() => encodeWithdrawalPayload(Buffer.alloc(MAX_WITHDRAWAL_PAYLOAD_BYTES + 1))).toThrow(/max/);
  });

  it('rejects a non-canonical high field byte', () => {
    const encoded = encodeWithdrawalPayload(Buffer.from([1]));
    encoded.fields[0] = Fr.fromHexString(`0x01${'00'.repeat(31)}`);

    expect(() => decodeWithdrawalPayload(encoded.payloadType, encoded.bytesLen, encoded.fields)).toThrow(/high byte/);
  });

  it('rejects a byte length above the selected tier limit', () => {
    const encoded = encodeWithdrawalPayload(Buffer.from([1]));

    expect(() => decodeWithdrawalPayload(encoded.payloadType, TIER_1K.maxBytes + 1, encoded.fields)).toThrow(/limit/);
  });

  it('rejects non-zero padding', () => {
    const encoded = encodeWithdrawalPayload(Buffer.from([1]));
    encoded.fields[1] = Fr.ONE;

    expect(() => decodeWithdrawalPayload(encoded.payloadType, encoded.bytesLen, encoded.fields)).toThrow(/padding/);
  });

  it('rejects a non-tier field count and invalid type', () => {
    const encoded = encodeWithdrawalPayload(Buffer.from([1]));
    expect(() => decodeWithdrawalPayload(encoded.payloadType, encoded.bytesLen, encoded.fields.slice(0, 1))).toThrow(
      /fixed/,
    );
    expect(() => encodeWithdrawalPayload(Buffer.alloc(0), 256)).toThrow(/u8/);
  });
});
