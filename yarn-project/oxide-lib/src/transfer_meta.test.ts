import { Fr } from '@aztec/aztec.js/fields';

import { describe, expect, it } from '@jest/globals';

import { createHash } from 'crypto';

import {
  TRANSFER_META_BYTES,
  TRANSFER_META_BYTES_PER_FIELD,
  TRANSFER_META_CODEC_ID,
  TRANSFER_META_CODEC_NAMESPACE,
  TRANSFER_META_FIELDS,
  TRANSFER_META_MAX_ENTRIES,
  decodeTransferMeta,
  emptyTransferMeta,
  encodeTransferMeta,
} from './transfer_meta.js';

/** Packs a raw (≤217-byte) buffer into the 7-field blob, for crafting adversarial payloads. */
function fieldsFromBytes(raw: Buffer): Fr[] {
  const bytes = Buffer.alloc(TRANSFER_META_BYTES);
  raw.copy(bytes);
  const fields: Fr[] = [];
  for (let i = 0; i < TRANSFER_META_FIELDS; i++) {
    const chunk = Buffer.alloc(32);
    bytes.copy(chunk, 1, i * TRANSFER_META_BYTES_PER_FIELD, (i + 1) * TRANSFER_META_BYTES_PER_FIELD);
    fields.push(Fr.fromBuffer(chunk));
  }
  return fields;
}

/** Codec id followed by raw entry bytes. */
function payload(...entries: (number[] | Buffer)[]): Buffer {
  return Buffer.concat([TRANSFER_META_CODEC_ID, ...entries.map(e => (Buffer.isBuffer(e) ? e : Buffer.from(e)))]);
}

const REFERENCE = Fr.fromBuffer(Buffer.alloc(32, 0x2a)); // 42

// Codec id + one entry's 2-byte header.
const MAX_SINGLE_VALUE = TRANSFER_META_BYTES - TRANSFER_META_CODEC_ID.length - 2;

describe('transfer meta codec', () => {
  it('pins the codec id to the namespace hash', () => {
    const expected = createHash('sha256').update(TRANSFER_META_CODEC_NAMESPACE, 'utf8').digest().subarray(0, 3);
    expect(TRANSFER_META_CODEC_ID.equals(expected)).toBe(true);
  });

  it.each([
    ['memo only', { memo: 'Encyclopedia Galactica subscription 🌌' }],
    ['reference only', { reference: REFERENCE }],
    ['memo and reference', { memo: 'invoice #42', reference: REFERENCE }],
    ['memo spanning field boundaries', { memo: 'x'.repeat(100) }],
    ['max-size memo', { memo: 'y'.repeat(MAX_SINGLE_VALUE) }],
    ['multibyte utf-8', { memo: 'こんにちは 👋🏽 ñ' }],
  ])('round-trips %s', (_, meta: { memo?: string; reference?: Fr }) => {
    const fields = encodeTransferMeta(meta);
    expect(fields.length).toBe(TRANSFER_META_FIELDS);
    const decoded = decodeTransferMeta(fields)!;
    expect(decoded.memo).toEqual(meta.memo);
    if (meta.reference) {
      expect(decoded.reference!.equals(meta.reference)).toBe(true);
    } else {
      expect(decoded.reference).toBeUndefined();
    }
    expect(decoded.unknownEntries).toEqual([]);
  });

  it('distinguishes an explicit empty meta from no meta', () => {
    expect(decodeTransferMeta(encodeTransferMeta({}))).toEqual({ unknownEntries: [] });
    expect(decodeTransferMeta(emptyTransferMeta())).toBeUndefined();
  });

  it('rejects payloads that do not fit', () => {
    expect(() => encodeTransferMeta({ memo: 'z'.repeat(MAX_SINGLE_VALUE + 1) })).toThrow(/overflows/);
    expect(() => encodeTransferMeta({ memo: 'a'.repeat(MAX_SINGLE_VALUE - 33), reference: REFERENCE })).toThrow(
      /overflows/,
    );
  });

  it('returns undefined for an unknown codec id', () => {
    expect(decodeTransferMeta(fieldsFromBytes(Buffer.from([0xde, 0xad, 0xbf, 0x01, 0x02, 0x68, 0x69])))).toBeUndefined();
  });

  it('accepts bigint fields', () => {
    const fields = encodeTransferMeta({ memo: 'hi' }).map(f => f.toBigInt());
    expect(decodeTransferMeta(fields)!.memo).toBe('hi');
  });

  it('uses the first 7 of a longer fields array and rejects a shorter one', () => {
    const fields = encodeTransferMeta({ memo: 'hi' });
    expect(decodeTransferMeta([...fields, Fr.random()])!.memo).toBe('hi');
    expect(() => decodeTransferMeta(fields.slice(0, 6))).toThrow(/needs 7/);
  });

  it('stops silently on a length that overruns the buffer', () => {
    // memo claims 255 bytes but the buffer ends first.
    expect(decodeTransferMeta(fieldsFromBytes(payload([0x01, 0xff, 0x41])))).toEqual({ unknownEntries: [] });
  });

  it('stops silently on a type byte with no room for a length', () => {
    const raw = Buffer.alloc(TRANSFER_META_BYTES);
    TRANSFER_META_CODEC_ID.copy(raw, 0);
    raw[TRANSFER_META_BYTES - 1] = 0x05;
    expect(decodeTransferMeta(fieldsFromBytes(raw))).toEqual({ unknownEntries: [] });
  });

  it('caps the entry count', () => {
    const raw = Buffer.alloc(TRANSFER_META_BYTES);
    TRANSFER_META_CODEC_ID.copy(raw, 0);
    for (let i = 0; i < 100; i++) {
      raw[TRANSFER_META_CODEC_ID.length + i * 2] = 0x07; // unknown type, zero length
    }
    const decoded = decodeTransferMeta(fieldsFromBytes(raw))!;
    expect(decoded.unknownEntries.length).toBe(TRANSFER_META_MAX_ENTRIES);
  });

  it('keeps the first of duplicate entries', () => {
    const first = Buffer.from('first', 'utf8');
    const second = Buffer.from('second', 'utf8');
    const raw = payload([0x01, first.length], first, [0x01, second.length], second);
    expect(decodeTransferMeta(fieldsFromBytes(raw))!.memo).toBe('first');
  });

  it('decodes invalid utf-8 memos with replacement characters instead of throwing', () => {
    expect(decodeTransferMeta(fieldsFromBytes(payload([0x01, 0x02, 0xff, 0xfe])))!.memo).toBe('��');
  });

  it('drops malformed references', () => {
    // Wrong length.
    const shortRef = decodeTransferMeta(fieldsFromBytes(payload([0x02, 0x04, 1, 2, 3, 4])))!;
    expect(shortRef.reference).toBeUndefined();
    // Non-canonical (>= BN254 modulus).
    const nonCanonical = decodeTransferMeta(fieldsFromBytes(payload([0x02, 0x20], Buffer.alloc(32, 0xff))))!;
    expect(nonCanonical.reference).toBeUndefined();
  });

  it('collects unknown entry types', () => {
    const decoded = decodeTransferMeta(fieldsFromBytes(payload([0x03, 0x02, 0xca, 0xfe])))!;
    expect(decoded.unknownEntries).toHaveLength(1);
    expect(decoded.unknownEntries[0].type).toBe(0x03);
    expect(decoded.unknownEntries[0].value.equals(Buffer.from([0xca, 0xfe]))).toBe(true);
  });
});
