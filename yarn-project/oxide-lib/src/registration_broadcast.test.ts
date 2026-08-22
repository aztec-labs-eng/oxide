import { describe, expect, it } from '@jest/globals';

import {
  MAX_REGISTRATION_SWEEP_PAYLOAD_BYTES,
  REGISTRATION_BROADCAST_EVENT_CALLDATA_FIELDS,
  packRegistrationPayload,
  unpackRegistrationPayload,
} from './registration_broadcast.js';

function patterned(len: number): Buffer {
  const bytes = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = (i * 7 + 1) % 256;
  }
  return bytes;
}

describe('registration broadcast payload codec', () => {
  // 992 bytes is the real max: a 256-byte record plus three 65-byte signatures, abi-encoded.
  it.each([0, 1, 31, 32, 256, 896, 992, MAX_REGISTRATION_SWEEP_PAYLOAD_BYTES])('round-trips %i bytes', len => {
    const payload = patterned(len);
    const { bytesLen, fields } = packRegistrationPayload(payload);
    expect(bytesLen).toBe(len);
    // The array is always the fixed size the Noir broadcast argument declares.
    expect(fields).toHaveLength(REGISTRATION_BROADCAST_EVENT_CALLDATA_FIELDS - 7);
    expect(unpackRegistrationPayload(bytesLen, fields).equals(payload)).toBe(true);
  });

  it('holds the worst-case registration sweep payload with headroom', () => {
    // abi.encode(bytes32[8] record, 65B consentSig, {u256,u256,65B} domainAuth, {u256,u256,65B} feeWaiver) = 992 bytes.
    expect(MAX_REGISTRATION_SWEEP_PAYLOAD_BYTES).toBeGreaterThanOrEqual(992);
  });

  it('round-trips through unpadded fields', () => {
    const payload = Buffer.from('deadbeef00c0ffee', 'hex');
    const { bytesLen, fields } = packRegistrationPayload(payload);
    expect(unpackRegistrationPayload(bytesLen, fields.slice(0, 1)).equals(payload)).toBe(true);
  });

  it('rejects an oversized payload', () => {
    expect(() => packRegistrationPayload(Buffer.alloc(MAX_REGISTRATION_SWEEP_PAYLOAD_BYTES + 1))).toThrow(/max/);
    expect(() => unpackRegistrationPayload(MAX_REGISTRATION_SWEEP_PAYLOAD_BYTES + 1, [])).toThrow(/max/);
  });

  it('rejects a byte length longer than the provided fields', () => {
    expect(() => unpackRegistrationPayload(32, packRegistrationPayload(Buffer.alloc(1)).fields.slice(0, 1))).toThrow(
      /fields/,
    );
  });
});
