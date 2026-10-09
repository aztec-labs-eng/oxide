import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { BufferReader } from '@aztec-labs/foundation/serialize';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytesStrict } from './field_bytes.js';
import {
  type WithdrawalFinalizationData,
  decodeFinalizationData,
  encodeFinalizationData,
} from './withdrawal_finalization_data.js';

/** Application fields in a private event for the pinned Aztec release. */
export const RECOVERY_CHUNK_FIELDS = 10;
export const RECOVERY_CHUNK_BYTES = RECOVERY_CHUNK_FIELDS * BYTES_PER_FIELD;

/** Version (u8) and body length (u16). The length tells where each withdrawal ends in the chunks. */
const RECOVERY_HEADER_BYTES = 3;
const RECOVERY_VERSION = 1;

/**
 * Split the recovery data of a withdrawal into the chunks of its `WithdrawalRecoveryChunk` events. The recovery data
 * is the complete finalization data, encrypted to the owner: a fallback for when no relayer finalizes the withdrawal.
 * `withdraw` emits the first chunk, and each `emit_withdrawal_recovery_chunk` call right after it in the batch emits
 * one more. Zeros pad the last chunk.
 */
export function chunkRecoveryData(finalizationData: WithdrawalFinalizationData): Fr[][] {
  const bytes = withRecoveryHeader(encodeFinalizationData(finalizationData));
  const chunks: Fr[][] = [];
  for (let offset = 0; offset < bytes.length; offset += RECOVERY_CHUNK_BYTES) {
    chunks.push(packBytesToFields(bytes.subarray(offset, offset + RECOVERY_CHUNK_BYTES), RECOVERY_CHUNK_FIELDS));
  }
  return chunks;
}

/**
 * Read all chunks of one transaction, token, and owner, in event order. Returns the finalization data of each
 * withdrawal.
 */
export function assembleRecoveryData(chunks: Fr[][]): WithdrawalFinalizationData[] {
  const assembled: WithdrawalFinalizationData[] = [];
  for (let i = 0; i < chunks.length; ) {
    const encodedLength = RECOVERY_HEADER_BYTES + readRecoveryBodyLength(unpackChunk(chunks[i]));
    const chunkCount = Math.ceil(encodedLength / RECOVERY_CHUNK_BYTES);
    if (i + chunkCount > chunks.length) {
      throw new Error(`Withdrawal recovery data at chunk ${i} needs ${chunkCount} chunks.`);
    }
    const bytes = Buffer.concat(chunks.slice(i, i + chunkCount).map(unpackChunk));
    if (bytes.subarray(encodedLength).some(byte => byte !== 0)) {
      throw new Error('Withdrawal recovery data has non-zero padding.');
    }
    assembled.push(decodeRecoveryBody(bytes.subarray(RECOVERY_HEADER_BYTES, encodedLength)));
    i += chunkCount;
  }
  return assembled;
}

function decodeRecoveryBody(body: Buffer): WithdrawalFinalizationData {
  const reader = new BufferReader(body);
  const finalizationData = decodeFinalizationData(reader);
  if (!reader.isEmpty()) {
    throw new Error('Trailing bytes in withdrawal recovery data.');
  }
  return finalizationData;
}

function withRecoveryHeader(body: Buffer): Buffer {
  if (body.length > 0xffff) {
    throw new Error('Withdrawal recovery data must fit in 65535 bytes.');
  }
  const header = Buffer.alloc(RECOVERY_HEADER_BYTES);
  header.writeUInt8(RECOVERY_VERSION, 0);
  header.writeUInt16BE(body.length, 1);
  return Buffer.concat([header, body]);
}

function readRecoveryBodyLength(bytes: Buffer): number {
  const reader = new BufferReader(bytes);
  if (reader.readUInt8() !== RECOVERY_VERSION) {
    throw new Error('Unsupported withdrawal recovery data version.');
  }
  return reader.readUInt16();
}

function unpackChunk(fields: Fr[]): Buffer {
  if (fields.length !== RECOVERY_CHUNK_FIELDS) {
    throw new Error(`A recovery chunk must contain ${RECOVERY_CHUNK_FIELDS} fields.`);
  }
  return unpackFieldsToBytesStrict(fields);
}
