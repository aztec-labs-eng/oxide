import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { BufferReader } from '@aztec-labs/foundation/serialize';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytesStrict } from './field_bytes.js';
import {
  type WithdrawalFinalizationData,
  encodeFinalizationData,
  readFinalizationData,
} from './withdrawal_finalization_data.js';

/** Application fields in a private event for the pinned Aztec release. */
export const RECOVERY_CHUNK_FIELDS = 10;
export const RECOVERY_CHUNK_BYTES = RECOVERY_CHUNK_FIELDS * BYTES_PER_FIELD;

/**
 * Split the recovery data of a withdrawal into the chunks of its `WithdrawalRecoveryChunk` events. The recovery data
 * is the complete finalization data, encrypted to the owner: a fallback for when no relayer finalizes the withdrawal.
 * `withdraw` emits the first chunk, and each `emit_withdrawal_recovery_chunk` call right after it in the batch emits
 * one more. Zeros pad the last chunk.
 */
export function chunkRecoveryData(finalizationData: WithdrawalFinalizationData): Fr[][] {
  const bytes = encodeFinalizationData(finalizationData);
  const chunks: Fr[][] = [];
  for (let offset = 0; offset < bytes.length; offset += RECOVERY_CHUNK_BYTES) {
    chunks.push(packBytesToFields(bytes.subarray(offset, offset + RECOVERY_CHUNK_BYTES), RECOVERY_CHUNK_FIELDS));
  }
  return chunks;
}

/**
 * Read all chunks of one transaction, token, and owner, in event order. Returns the finalization data of each
 * withdrawal. Each withdrawal starts a new chunk, and its encoding gives its own length.
 */
export function assembleRecoveryData(chunks: Fr[][]): WithdrawalFinalizationData[] {
  const reader = new BufferReader(Buffer.concat(chunks.map(unpackChunk)));
  const assembled: WithdrawalFinalizationData[] = [];
  while (!reader.isEmpty()) {
    assembled.push(readFinalizationData(reader));
    // All chunks have the same length, so the remainder is the padding to the end of this chunk.
    const padding = reader.readBytes(reader.remainingBytes() % RECOVERY_CHUNK_BYTES);
    if (padding.some(byte => byte !== 0)) {
      throw new Error('Withdrawal recovery data has non-zero padding.');
    }
  }
  return assembled;
}

function unpackChunk(fields: Fr[]): Buffer {
  if (fields.length !== RECOVERY_CHUNK_FIELDS) {
    throw new Error(`A recovery chunk must contain ${RECOVERY_CHUNK_FIELDS} fields.`);
  }
  return unpackFieldsToBytesStrict(fields);
}
