import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { BufferReader } from '@aztec-labs/foundation/serialize';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytesStrict } from './field_bytes.js';
import {
  WITHDRAWAL_HEADER_BYTES,
  type WithdrawalFinalizationData,
  assertWithdrawalBodyFits,
  decodeFinalizationData,
  encodeFinalizationData,
  encodeLengthPrefixed,
  readWithdrawalBodyLength,
  withWithdrawalHeader,
} from './withdrawal_finalization_data.js';

/** Application fields in a private event for the pinned Aztec release. */
export const RECOVERY_CHUNK_FIELDS = 10;
export const RECOVERY_CHUNK_BYTES = RECOVERY_CHUNK_FIELDS * BYTES_PER_FIELD;

/**
 * Encrypted to the owner: a fallback for when no relayer finalizes the withdrawal. The content is app-defined; this
 * module implements the default, the complete finalization data and the app's `meta`. The token emits it in
 * `WithdrawalRecoveryChunk` events: `withdraw` emits the first chunk, and each `emit_withdrawal_recovery_chunk` call
 * right after it in the batch emits one more.
 */
export interface WithdrawalRecoveryData {
  finalizationData: WithdrawalFinalizationData;
  /** Application data for the owner, such as a refund secret. */
  meta: Buffer;
}

/** Encode the recovery data, without its header. */
export function encodeRecoveryData(data: WithdrawalRecoveryData): Buffer {
  const body = Buffer.concat([encodeFinalizationData(data.finalizationData), encodeLengthPrefixed(data.meta)]);
  assertWithdrawalBodyFits(body.length);
  return body;
}

export function decodeRecoveryData(body: Buffer): WithdrawalRecoveryData {
  const reader = new BufferReader(body);
  const data = { finalizationData: decodeFinalizationData(reader), meta: reader.readBytes(reader.readUInt16()) };
  if (!reader.isEmpty()) {
    throw new Error('Trailing bytes in withdrawal recovery data.');
  }
  return data;
}

/** Split the encoded recovery data into the chunks of its `WithdrawalRecoveryChunk` events. */
export function chunkRecoveryData(body: Buffer): Fr[][] {
  const bytes = withWithdrawalHeader(body);
  const chunks: Fr[][] = [];
  for (let offset = 0; offset < bytes.length; offset += RECOVERY_CHUNK_BYTES) {
    chunks.push(packBytesToFields(bytes.subarray(offset, offset + RECOVERY_CHUNK_BYTES), RECOVERY_CHUNK_FIELDS));
  }
  return chunks;
}

/**
 * Read all chunks of one transaction, token, and owner, in event order. Returns the encoded recovery data of each
 * withdrawal, without its header.
 */
export function assembleRecoveryData(chunks: Fr[][]): Buffer[] {
  const assembled: Buffer[] = [];
  for (let i = 0; i < chunks.length; ) {
    const encodedLength = WITHDRAWAL_HEADER_BYTES + readWithdrawalBodyLength(unpackChunk(chunks[i]));
    const chunkCount = Math.ceil(encodedLength / RECOVERY_CHUNK_BYTES);
    if (i + chunkCount > chunks.length) {
      throw new Error(`Withdrawal recovery data at chunk ${i} needs ${chunkCount} chunks.`);
    }
    const bytes = Buffer.concat(chunks.slice(i, i + chunkCount).map(unpackChunk));
    if (bytes.subarray(encodedLength).some(byte => byte !== 0)) {
      throw new Error('Withdrawal recovery data has non-zero padding.');
    }
    assembled.push(bytes.subarray(WITHDRAWAL_HEADER_BYTES, encodedLength));
    i += chunkCount;
  }
  return assembled;
}

function unpackChunk(fields: Fr[]): Buffer {
  if (fields.length !== RECOVERY_CHUNK_FIELDS) {
    throw new Error(`A recovery chunk must contain ${RECOVERY_CHUNK_FIELDS} fields.`);
  }
  return unpackFieldsToBytesStrict(RECOVERY_CHUNK_BYTES, fields);
}
