import { Fr } from '@aztec/aztec.js/fields';

/**
 * TLV codec for the opaque `meta: [Field; 7]` blob in the OxideToken `Transfer` event. The contract passes the blob
 * through unparsed; this is the reference client encoding. Layout, over the flat byte buffer (31 bytes packed per
 * field, below the BN254 modulus): byte 0 is the format version, then `[type: u8][len: u8][value: len bytes]` entries.
 * Type 0x00 terminates (the rest is zero fill), and values may span field boundaries.
 */
export const TRANSFER_META_FIELDS = 7;
export const TRANSFER_META_BYTES_PER_FIELD = 31;
export const TRANSFER_META_BYTES = TRANSFER_META_FIELDS * TRANSFER_META_BYTES_PER_FIELD; // 217
export const TRANSFER_META_VERSION = 0x01;
/** Defense against entry-count bombs; honest payloads have a handful of entries. */
export const TRANSFER_META_MAX_ENTRIES = 32;

export const TRANSFER_META_TYPE_TERMINATOR = 0x00;
export const TRANSFER_META_TYPE_MEMO = 0x01;
export const TRANSFER_META_TYPE_REFERENCE = 0x02;

/** What a sender attaches to a transfer. */
export interface TransferMeta {
  /** Human-readable note, UTF-8. */
  memo?: string;
  /** Payment/invoice id, opaque bytes (e.g. a 32-byte hash). */
  reference?: Uint8Array;
}

/** An entry with a type this codec doesn't know; newer senders may emit them. */
export interface TransferMetaUnknownEntry {
  type: number;
  value: Buffer;
}

export interface DecodedTransferMeta {
  memo?: string;
  reference?: Buffer;
  unknownEntries: TransferMetaUnknownEntry[];
}

/** The blob a meta-less transfer sends; all-zero, so it decodes as "no meta" (version 0). */
export function emptyTransferMeta(): Fr[] {
  return Array.from({ length: TRANSFER_META_FIELDS }, () => Fr.ZERO);
}

/** Packs meta into the 7-field blob. Throws when the payload doesn't fit. */
export function encodeTransferMeta(meta: TransferMeta): Fr[] {
  const bytes = Buffer.alloc(TRANSFER_META_BYTES);
  bytes[0] = TRANSFER_META_VERSION;
  let offset = 1;

  const writeEntry = (type: number, value: Uint8Array, label: string) => {
    if (value.length > 0xff) {
      throw new Error(`Transfer meta ${label} is ${value.length} bytes (max 255).`);
    }
    if (offset + 2 + value.length > TRANSFER_META_BYTES) {
      throw new Error(`Transfer meta overflows ${TRANSFER_META_BYTES} bytes.`);
    }
    bytes[offset] = type;
    bytes[offset + 1] = value.length;
    bytes.set(value, offset + 2);
    offset += 2 + value.length;
  };

  if (meta.memo !== undefined) {
    writeEntry(TRANSFER_META_TYPE_MEMO, Buffer.from(meta.memo, 'utf8'), 'memo');
  }
  if (meta.reference !== undefined) {
    writeEntry(TRANSFER_META_TYPE_REFERENCE, meta.reference, 'reference');
  }

  const fields: Fr[] = [];
  for (let i = 0; i < TRANSFER_META_FIELDS; i++) {
    const chunk = Buffer.alloc(32);
    bytes.copy(chunk, 1, i * TRANSFER_META_BYTES_PER_FIELD, (i + 1) * TRANSFER_META_BYTES_PER_FIELD);
    fields.push(Fr.fromBuffer(chunk));
  }
  return fields;
}

/**
 * Unpacks a meta blob. Returns `undefined` for unknown versions (including the all-zero blob of a meta-less
 * transfer). The blob is untrusted sender input: malformed or truncated tails end parsing silently, entry count is
 * capped, duplicates are first-wins, and invalid UTF-8 in the memo becomes replacement characters. Never throws on
 * blob contents, only on a `fields` array shorter than 7.
 */
export function decodeTransferMeta(fields: readonly (Fr | bigint)[]): DecodedTransferMeta | undefined {
  if (fields.length < TRANSFER_META_FIELDS) {
    throw new Error(`Transfer meta needs ${TRANSFER_META_FIELDS} fields, got ${fields.length}.`);
  }
  const bytes = Buffer.alloc(TRANSFER_META_BYTES);
  for (let i = 0; i < TRANSFER_META_FIELDS; i++) {
    new Fr(fields[i]).toBuffer().copy(bytes, i * TRANSFER_META_BYTES_PER_FIELD, 1);
  }

  if (bytes[0] !== TRANSFER_META_VERSION) {
    return undefined;
  }

  const decoded: DecodedTransferMeta = { unknownEntries: [] };
  let offset = 1;
  for (let entries = 0; entries < TRANSFER_META_MAX_ENTRIES; entries++) {
    if (offset >= TRANSFER_META_BYTES || bytes[offset] === TRANSFER_META_TYPE_TERMINATOR) {
      break;
    }
    const type = bytes[offset];
    if (offset + 1 >= TRANSFER_META_BYTES) {
      break;
    }
    const len = bytes[offset + 1];
    if (offset + 2 + len > TRANSFER_META_BYTES) {
      break;
    }
    const value = Buffer.from(bytes.subarray(offset + 2, offset + 2 + len));
    offset += 2 + len;

    if (type === TRANSFER_META_TYPE_MEMO) {
      decoded.memo ??= new TextDecoder('utf-8', { fatal: false }).decode(value);
    } else if (type === TRANSFER_META_TYPE_REFERENCE) {
      decoded.reference ??= value;
    } else {
      decoded.unknownEntries.push({ type, value });
    }
  }
  return decoded;
}
