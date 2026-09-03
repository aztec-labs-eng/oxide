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

describe('SIPA intent payload codec', () => {
  // 160 bytes is the deposit payload (abi.encode(bytes intentData=32, bytes proofs=0)); ~1088 is registration.
  it.each([0, 1, 31, 32, 160, 288, 1088, MAX_SIPA_INTENT_PAYLOAD_BYTES])('round-trips %i bytes', len => {
    const payload = patterned(len);
    const { bytesLen, fields } = packIntentPayload(payload);
    expect(bytesLen).toBe(len);
    // The array is always the fixed size the Noir broadcast argument declares.
    expect(fields).toHaveLength(
      SIPA_INTENT_BROADCAST_EVENT_CALLDATA_FIELDS - SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS,
    );
    expect(unpackIntentPayload(bytesLen, fields).equals(payload)).toBe(true);
  });

  it('holds the worst-case registration intent payload with headroom', () => {
    // abi.encode(bytes intentData=416B (incl. termsCommitment), bytes proofs=736B (consentSig + domainAuth +
    // signedTerms)) = 1280 bytes.
    expect(MAX_SIPA_INTENT_PAYLOAD_BYTES).toBeGreaterThanOrEqual(1280);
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
