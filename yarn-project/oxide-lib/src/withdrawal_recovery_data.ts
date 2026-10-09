import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { BufferReader } from '@aztec-labs/foundation/serialize';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytesStrict } from './field_bytes.js';
import {
  WITHDRAWAL_HEADER_BYTES,
  type WithdrawalFinalizationData,
  encodeFinalizationData,
  readFinalizationData,
  readWithdrawalHeader,
  sizedBytes,
  withWithdrawalHeader,
} from './withdrawal_finalization_data.js';

/** Application fields in a private event for the pinned Aztec release. */
export const RECOVERY_DATA_CHUNK_FIELDS = 10;
export const RECOVERY_DATA_CHUNK_BYTES = RECOVERY_DATA_CHUNK_FIELDS * BYTES_PER_FIELD;

/**
 * Encrypted to the owner: a fallback for when no relayer finalizes the withdrawal. The content is app-defined; this
 * module implements the default, the complete finalization data and the app's private data. The token emits it in
 * `WithdrawalRecoveryDataChunk` events: `withdraw` emits the first chunk, and each
 * `emit_withdrawal_recovery_data_chunk` call right after it in the batch emits one more.
 */
export interface WithdrawalRecoveryData {
  finalizationData: WithdrawalFinalizationData;
  /** Application data for the owner, such as a refund secret. */
  privateData: Buffer;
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
  const body = Buffer.concat([encodeFinalizationData(data.finalizationData), sizedBytes(data.privateData)]);
  withWithdrawalHeader(withdrawalIndex, body);
  return { withdrawalIndex, body };
}

export function decodeRecoveryData(encoded: EncodedWithdrawalRecoveryData): WithdrawalRecoveryData {
  const reader = new BufferReader(encoded.body);
  const data = { finalizationData: readFinalizationData(reader), privateData: reader.readBytes(reader.readUInt16()) };
  if (!reader.isEmpty()) {
    throw new Error('Trailing bytes in withdrawal recovery data.');
  }
  return data;
}

/** Split the encoded recovery data into the chunks of its `WithdrawalRecoveryDataChunk` events. */
export function chunkRecoveryData(encoded: EncodedWithdrawalRecoveryData): Fr[][] {
  const bytes = withWithdrawalHeader(encoded.withdrawalIndex, encoded.body);
  const chunks: Fr[][] = [];
  for (let offset = 0; offset < bytes.length; offset += RECOVERY_DATA_CHUNK_BYTES) {
    chunks.push(
      packBytesToFields(bytes.subarray(offset, offset + RECOVERY_DATA_CHUNK_BYTES), RECOVERY_DATA_CHUNK_FIELDS),
    );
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
    const chunkCount = Math.ceil(encodedLength / RECOVERY_DATA_CHUNK_BYTES);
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
  if (fields.length !== RECOVERY_DATA_CHUNK_FIELDS) {
    throw new Error(`A recovery data chunk must contain ${RECOVERY_DATA_CHUNK_FIELDS} fields.`);
  }
  return unpackFieldsToBytesStrict(RECOVERY_DATA_CHUNK_BYTES, fields);
}
