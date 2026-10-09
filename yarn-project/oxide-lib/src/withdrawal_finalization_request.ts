import { BufferReader } from '@aztec-labs/foundation/serialize';

import {
  type WithdrawalFinalizationData,
  decodeFinalizationData,
  encodeFinalizationData,
} from './withdrawal_finalization_data.js';

/**
 * A finalization request is public and complete: it lets a relayer finalize the withdrawal, and a prover claim its
 * tip. The client broadcasts it in the initiation tx.
 */
export function encodeFinalizationRequest(finalizationData: WithdrawalFinalizationData): Buffer {
  return encodeFinalizationData(finalizationData);
}

export function decodeFinalizationRequest(bytes: Buffer): WithdrawalFinalizationData {
  const reader = new BufferReader(bytes);
  const finalizationData = decodeFinalizationData(reader);
  if (!reader.isEmpty()) {
    throw new Error('Trailing bytes in finalization request.');
  }
  return finalizationData;
}
