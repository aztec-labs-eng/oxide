import { describe, expect, it } from '@jest/globals';

import { BYTES_PER_FIELD } from './field_bytes.js';
import {
  MAX_SIPA_INTENT_PAYLOAD_BYTES,
  SIPA_INTENT_BROADCAST_TIERS,
  packIntentPayload,
  unpackIntentPayload,
} from './intent_payload.js';

const [SMALL_TIER, LARGE_TIER] = SIPA_INTENT_BROADCAST_TIERS;

function patterned(len: number): Buffer {
  const bytes = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = (i * 7 + 1) % 256;
  }
  return bytes;
}

describe('SIPA intent payload codec', () => {
  // 160 bytes is the deposit payload (abi.encode(bytes intentData=32, bytes proofs=0)); 1216 is registration.
  it.each([0, 1, 31, 32, 160, 288, 1216, MAX_SIPA_INTENT_PAYLOAD_BYTES])('round-trips %i bytes', len => {
    const payload = patterned(len);
    const { tier, bytesLen, fields } = packIntentPayload(payload);
    expect(bytesLen).toBe(len);
    // The array is always the fixed size the tier's Noir broadcast argument declares.
    expect(fields).toHaveLength(tier.fields);
    expect(unpackIntentPayload(bytesLen, fields).equals(payload)).toBe(true);
  });

  it('dispatches to the smallest tier that fits', () => {
    const smallCapacity = SMALL_TIER.fields * BYTES_PER_FIELD;
    expect(packIntentPayload(Buffer.alloc(0)).tier).toBe(SMALL_TIER);
    // The deposit payload is what the small tier exists for.
    expect(packIntentPayload(Buffer.alloc(160)).tier).toBe(SMALL_TIER);
    expect(packIntentPayload(Buffer.alloc(smallCapacity)).tier).toBe(SMALL_TIER);
    expect(packIntentPayload(Buffer.alloc(smallCapacity + 1)).tier).toBe(LARGE_TIER);
    expect(packIntentPayload(Buffer.alloc(MAX_SIPA_INTENT_PAYLOAD_BYTES)).tier).toBe(LARGE_TIER);
  });

  it('holds a registration intent payload carrying a signed ERC-4337 UserOp', () => {
    // The widest registration — operator-signed terms plus the XMTP binding write — measures 1536 bytes, which
    // `l1-contracts`'s intent codec test pins. The cap keeps headroom for a codec that grows again.
    expect(MAX_SIPA_INTENT_PAYLOAD_BYTES).toBeGreaterThanOrEqual(2048);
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
