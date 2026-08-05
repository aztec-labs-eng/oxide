import { Fr } from '@aztec/aztec.js/fields';

import { describe, expect, it } from '@jest/globals';

import {
  TRANSFER_META_BYTES,
  TRANSFER_META_BYTES_PER_FIELD,
  TRANSFER_META_FIELDS,
  TRANSFER_META_MAX_ENTRIES,
  TRANSFER_META_VERSION,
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

// Version byte + one entry's 2-byte header.
const MAX_SINGLE_VALUE = TRANSFER_META_BYTES - 3;

describe('transfer meta codec', () => {
  it.each([
    ['memo only', { memo: 'Encyclopedia Galactica subscription 🌌' }],
    ['reference only', { reference: Buffer.alloc(32, 0x2a) }], // 42
    ['memo and reference', { memo: 'invoice #42', reference: Buffer.alloc(32, 0x2a) }],
    ['memo spanning field boundaries', { memo: 'x'.repeat(100) }],
    ['max-size memo', { memo: 'y'.repeat(MAX_SINGLE_VALUE) }],
    ['multibyte utf-8', { memo: 'こんにちは 👋🏽 ñ' }],
  ])('round-trips %s', (_, meta) => {
    const fields = encodeTransferMeta(meta);
    expect(fields.length).toBe(TRANSFER_META_FIELDS);
    const decoded = decodeTransferMeta(fields)!;
    expect(decoded.memo).toEqual(meta.memo);
    if (meta.reference) {
      expect(decoded.reference!.equals(Buffer.from(meta.reference))).toBe(true);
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
    expect(() => encodeTransferMeta({ reference: Buffer.alloc(300) })).toThrow(/max 255/);
    expect(() =>
      encodeTransferMeta({ memo: 'a'.repeat(150), reference: Buffer.alloc(100) }),
    ).toThrow(/overflows/);
  });

  it('returns undefined for unknown versions', () => {
    expect(decodeTransferMeta(fieldsFromBytes(Buffer.from([0x02, 0x01, 0x03, 0xaa])))).toBeUndefined();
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
    const decoded = decodeTransferMeta(fieldsFromBytes(Buffer.from([TRANSFER_META_VERSION, 0x01, 0xff, 0x41])))!;
    expect(decoded).toEqual({ unknownEntries: [] });
  });

  it('stops silently on a type byte with no room for a length', () => {
    const raw = Buffer.alloc(TRANSFER_META_BYTES);
    raw[0] = TRANSFER_META_VERSION;
    raw[TRANSFER_META_BYTES - 1] = 0x05;
    expect(decodeTransferMeta(fieldsFromBytes(raw))).toEqual({ unknownEntries: [] });
  });

  it('caps the entry count', () => {
    const raw = Buffer.alloc(TRANSFER_META_BYTES);
    raw[0] = TRANSFER_META_VERSION;
    for (let i = 0; i < 100; i++) {
      raw[1 + i * 2] = 0x07; // unknown type, zero length
    }
    const decoded = decodeTransferMeta(fieldsFromBytes(raw))!;
    expect(decoded.unknownEntries.length).toBe(TRANSFER_META_MAX_ENTRIES);
  });

  it('keeps the first of duplicate entries', () => {
    const first = Buffer.from('first', 'utf8');
    const second = Buffer.from('second', 'utf8');
    const raw = Buffer.concat([
      Buffer.from([TRANSFER_META_VERSION]),
      Buffer.from([0x01, first.length]),
      first,
      Buffer.from([0x01, second.length]),
      second,
    ]);
    expect(decodeTransferMeta(fieldsFromBytes(raw))!.memo).toBe('first');
  });

  it('decodes invalid utf-8 memos with replacement characters instead of throwing', () => {
    const raw = Buffer.from([TRANSFER_META_VERSION, 0x01, 0x02, 0xff, 0xfe]);
    expect(decodeTransferMeta(fieldsFromBytes(raw))!.memo).toBe('��');
  });

  it('collects unknown entry types', () => {
    const raw = Buffer.from([TRANSFER_META_VERSION, 0x03, 0x02, 0xca, 0xfe]);
    const decoded = decodeTransferMeta(fieldsFromBytes(raw))!;
    expect(decoded.unknownEntries).toHaveLength(1);
    expect(decoded.unknownEntries[0].type).toBe(0x03);
    expect(decoded.unknownEntries[0].value.equals(Buffer.from([0xca, 0xfe]))).toBe(true);
  });
});
