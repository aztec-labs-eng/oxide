import { describe, expect, it } from '@jest/globals';

import {
  MAX_SIPA_INTENT_PAYLOAD_BYTES,
  SIPA_INTENT_BROADCAST_EVENT_CALLDATA_FIELDS,
  SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS,
  packIntentPayload,
  unpackIntentPayload,
} from './intent_payload.js';

function patterned(len: number): Buffer {
  const bytes = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = (i * 7 + 1) % 256;
  }
  return bytes;
}

const DEPOSIT_PAYLOAD_BYTES = 160;

describe('SIPA intent payload codec', () => {
  it.each([0, 1, 31, 32, DEPOSIT_PAYLOAD_BYTES, MAX_SIPA_INTENT_PAYLOAD_BYTES])('round-trips %i bytes', len => {
    const payload = patterned(len);
    const { bytesLen, fields } = packIntentPayload(payload);
    expect(bytesLen).toBe(len);
    expect(fields).toHaveLength(
      SIPA_INTENT_BROADCAST_EVENT_CALLDATA_FIELDS - SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS,
    );
    expect(unpackIntentPayload(bytesLen, fields).equals(payload)).toBe(true);
  });

  it('round-trips through unpadded fields', () => {
    const payload = Buffer.from('deadbeef00c0ffee', 'hex');
    const { bytesLen, fields } = packIntentPayload(payload);
    expect(unpackIntentPayload(bytesLen, fields.slice(0, 1)).equals(payload)).toBe(true);
  });

  it('rejects an oversized payload', () => {
    expect(() => packIntentPayload(Buffer.alloc(MAX_SIPA_INTENT_PAYLOAD_BYTES + 1))).toThrow(/max/);
    expect(() => unpackIntentPayload(MAX_SIPA_INTENT_PAYLOAD_BYTES + 1, [])).toThrow(/max/);
  });

  it('rejects a byte length longer than the provided fields', () => {
    expect(() => unpackIntentPayload(32, packIntentPayload(Buffer.alloc(1)).fields.slice(0, 1))).toThrow(/fields/);
  });
});
