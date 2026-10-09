import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { BufferReader } from '@aztec-labs/foundation/serialize';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytesStrict } from './field_bytes.js';
import {
  WITHDRAWAL_HEADER_BYTES,
  type WithdrawalFinalizationData,
  assertWithdrawalHeaderFits,
  decodeFinalizationData,
  encodeFinalizationData,
  encodeLengthPrefixed,
  readWithdrawalHeader,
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

/** The encoded recovery data, without its header. */
export interface EncodedWithdrawalRecoveryData {
  withdrawalIndex: number;
  body: Buffer;
}

export function encodeRecoveryData(
  data: WithdrawalRecoveryData,
  withdrawalIndex: number,
): EncodedWithdrawalRecoveryData {
  const body = Buffer.concat([encodeFinalizationData(data.finalizationData), encodeLengthPrefixed(data.meta)]);
  assertWithdrawalHeaderFits(withdrawalIndex, body.length);
  return { withdrawalIndex, body };
}

export function decodeRecoveryData(encoded: EncodedWithdrawalRecoveryData): WithdrawalRecoveryData {
  const reader = new BufferReader(encoded.body);
  const data = { finalizationData: decodeFinalizationData(reader), meta: reader.readBytes(reader.readUInt16()) };
  if (!reader.isEmpty()) {
    throw new Error('Trailing bytes in withdrawal recovery data.');
  }
  return data;
}

/** Split the encoded recovery data into the chunks of its `WithdrawalRecoveryChunk` events. */
export function chunkRecoveryData(encoded: EncodedWithdrawalRecoveryData): Fr[][] {
  const bytes = withWithdrawalHeader(encoded.withdrawalIndex, encoded.body);
  const chunks: Fr[][] = [];
  for (let offset = 0; offset < bytes.length; offset += RECOVERY_CHUNK_BYTES) {
    chunks.push(packBytesToFields(bytes.subarray(offset, offset + RECOVERY_CHUNK_BYTES), RECOVERY_CHUNK_FIELDS));
  }
  return chunks;
}

/** Read all chunks of one transaction, token, and owner, in event order. */
export function assembleRecoveryData(chunks: Fr[][]): EncodedWithdrawalRecoveryData[] {
  const assembled: EncodedWithdrawalRecoveryData[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < chunks.length; ) {
    const { withdrawalIndex, bodyLength } = readWithdrawalHeader(unpackChunk(chunks[i]));
    const encodedLength = WITHDRAWAL_HEADER_BYTES + bodyLength;
    const chunkCount = Math.ceil(encodedLength / RECOVERY_CHUNK_BYTES);
    if (i + chunkCount > chunks.length) {
      throw new Error(`Withdrawal recovery data at chunk ${i} needs ${chunkCount} chunks.`);
    }
    if (seen.has(withdrawalIndex)) {
      throw new Error(`Duplicate withdrawal index ${withdrawalIndex}.`);
    }
    seen.add(withdrawalIndex);
    const bytes = Buffer.concat(chunks.slice(i, i + chunkCount).map(unpackChunk));
    if (bytes.subarray(encodedLength).some(byte => byte !== 0)) {
      throw new Error('Withdrawal recovery data has non-zero padding.');
    }
    assembled.push({ withdrawalIndex, body: bytes.subarray(WITHDRAWAL_HEADER_BYTES, encodedLength) });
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
