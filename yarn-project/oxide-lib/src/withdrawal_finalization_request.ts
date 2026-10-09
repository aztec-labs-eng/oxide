import { BufferReader } from '@aztec-labs/foundation/serialize';

import type { Hex } from 'viem';

import {
  type WithdrawalFinalizationData,
  decodeFinalizationData,
  encodeFinalizationData,
} from './withdrawal_finalization_data.js';

const REQUEST_MAGIC = Buffer.from('OXFR');
const REQUEST_VERSION = 1;

/** A finalization request handed over offchain. It names its initiation tx, because no broadcast tx does. */
export interface ExportedFinalizationRequest {
  txHash: string;
  l2Token: string;
  request: Hex;
}

/**
 * A finalization request is public and complete: it lets a relayer finalize the withdrawal, and a prover claim its
 * tip. The client broadcasts it in the initiation tx, or hands it over offchain as an {@link ExportedFinalizationRequest}.
 */
export function encodeFinalizationRequest(finalizationData: WithdrawalFinalizationData): Buffer {
  return Buffer.concat([REQUEST_MAGIC, Buffer.of(REQUEST_VERSION), encodeFinalizationData(finalizationData)]);
}

export function hasFinalizationRequestMagic(bytes: Buffer): boolean {
  return bytes.subarray(0, REQUEST_MAGIC.length).equals(REQUEST_MAGIC);
}

export function decodeFinalizationRequest(bytes: Buffer): WithdrawalFinalizationData {
  if (!hasFinalizationRequestMagic(bytes)) {
    throw new Error('Not a finalization request.');
  }
  const reader = new BufferReader(bytes.subarray(REQUEST_MAGIC.length));
  if (reader.readUInt8() !== REQUEST_VERSION) {
    throw new Error('Unsupported finalization request version.');
  }
  const finalizationData = decodeFinalizationData(reader);
  if (!reader.isEmpty()) {
    throw new Error('Trailing bytes in finalization request.');
  }
  return finalizationData;
}

/** Parse the `request` field of an {@link ExportedFinalizationRequest}. */
export function decodeFinalizationRequestHex(request: Hex): WithdrawalFinalizationData {
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(request)) {
    throw new Error('Finalization request must be a hex byte string.');
  }
  return decodeFinalizationRequest(Buffer.from(request.slice(2), 'hex'));
}
