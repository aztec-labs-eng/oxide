import { MAX_FR_CALLDATA_TO_ALL_ENQUEUED_CALLS } from '@aztec/constants';

import { describe, expect, it } from '@jest/globals';

import { BYTES_PER_FIELD } from './field_bytes.js';
import {
  MAX_SIPA_INTENT_PAYLOAD_BYTES,
  SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS,
  SIPA_INTENT_BROADCAST_TIERS,
  packIntentPayload,
  unpackIntentPayload,
} from './intent_payload.js';

const [SMALL_TIER, LARGE_TIER, XLARGE_TIER] = SIPA_INTENT_BROADCAST_TIERS;

function patterned(len: number): Buffer {
  const bytes = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = (i * 7 + 1) % 256;
  }
  return bytes;
}

describe('SIPA intent payload codec', () => {
  // 160 bytes is the deposit payload (abi.encode(bytes intentData=32, bytes proofs=0)); 1248 is registration.
  it.each([0, 1, 31, 32, 160, 288, 1248, MAX_SIPA_INTENT_PAYLOAD_BYTES])('round-trips %i bytes', len => {
    const payload = patterned(len);
    const { tier, bytesLen, fields } = packIntentPayload(payload);
    expect(bytesLen).toBe(len);
    // The array is always the fixed size the tier's Noir broadcast argument declares.
    expect(fields).toHaveLength(tier.fields);
    expect(unpackIntentPayload(bytesLen, fields).equals(payload)).toBe(true);
  });

  it('dispatches to the smallest tier that fits', () => {
    expect(packIntentPayload(Buffer.alloc(0)).tier).toBe(SMALL_TIER);
    // The deposit payload is what the small tier exists for; registration is what the large one exists for.
    expect(packIntentPayload(Buffer.alloc(160)).tier).toBe(SMALL_TIER);
    expect(packIntentPayload(Buffer.alloc(1248)).tier).toBe(LARGE_TIER);
    expect(packIntentPayload(Buffer.alloc(MAX_SIPA_INTENT_PAYLOAD_BYTES)).tier).toBe(XLARGE_TIER);
  });

  it('promotes a payload one byte past a tier to the next tier', () => {
    for (const [i, tier] of SIPA_INTENT_BROADCAST_TIERS.entries()) {
      const capacity = tier.fields * BYTES_PER_FIELD;
      expect(packIntentPayload(Buffer.alloc(capacity)).tier).toBe(tier);
      if (i + 1 < SIPA_INTENT_BROADCAST_TIERS.length) {
        expect(packIntentPayload(Buffer.alloc(capacity + 1)).tier).toBe(SIPA_INTENT_BROADCAST_TIERS[i + 1]);
      }
    }
  });

  it('orders the tiers smallest first', () => {
    const fields = SIPA_INTENT_BROADCAST_TIERS.map(t => t.fields);
    expect(fields).toEqual([...fields].sort((a, b) => a - b));
    expect(new Set(SIPA_INTENT_BROADCAST_TIERS.map(t => t.method)).size).toBe(SIPA_INTENT_BROADCAST_TIERS.length);
  });

  it('holds a registration intent payload carrying a signed ERC-4337 UserOp', () => {
    // The widest registration — the operator signs the terms — measures 1248 bytes; `l1-contracts`'s intent codec
    // test checks it against this cap. The large tier is sized past that so a codec that grows again still fits.
    expect(LARGE_TIER.fields * BYTES_PER_FIELD).toBeGreaterThanOrEqual(2048);
  });

  it('keeps every tier inside the per-tx enqueued-calldata budget', () => {
    // A broadcast's enqueued `sipa_broadcast_event()` call spends prefix + payload fields out of the budget every
    // enqueued call in the tx shares, so no tier may claim it all: the broadcast is batched with fee-payment calls.
    for (const tier of SIPA_INTENT_BROADCAST_TIERS) {
      const calldataFields = SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS + tier.fields;
      expect(calldataFields).toBeLessThan(MAX_FR_CALLDATA_TO_ALL_ENQUEUED_CALLS / 2);
    }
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
