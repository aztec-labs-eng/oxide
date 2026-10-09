import { BufferReader } from '@aztec-labs/foundation/serialize';

import type { Hex } from 'viem';

import {
  type WithdrawalFinalizationData,
  decodeFinalizationData,
  encodeFinalizationData,
  splitWithdrawalHeader,
  withWithdrawalHeader,
} from './withdrawal_finalization_data.js';

const REQUEST_MAGIC = Buffer.from('OXFR');

/**
 * Public and complete: lets a relayer finalize the withdrawal, and a prover claim its tip. The client broadcasts it in
 * the initiation tx, or hands it over offchain as an {@link ExportedFinalizationRequest}.
 */
export interface WithdrawalFinalizationRequest {
  withdrawalIndex: number;
  finalizationData: WithdrawalFinalizationData;
}

/** A finalization request handed over offchain. It names its initiation tx, because no broadcast tx does. */
export interface ExportedFinalizationRequest {
  txHash: string;
  l2Token: string;
  request: Hex;
}

export function encodeFinalizationRequest(request: WithdrawalFinalizationRequest): Buffer {
  return Buffer.concat([
    REQUEST_MAGIC,
    withWithdrawalHeader(request.withdrawalIndex, encodeFinalizationData(request.finalizationData)),
  ]);
}

export function hasFinalizationRequestMagic(bytes: Buffer): boolean {
  return bytes.subarray(0, REQUEST_MAGIC.length).equals(REQUEST_MAGIC);
}

export function decodeFinalizationRequest(bytes: Buffer): WithdrawalFinalizationRequest {
  if (!hasFinalizationRequestMagic(bytes)) {
    throw new Error('Not a finalization request.');
  }
  const { withdrawalIndex, body } = splitWithdrawalHeader(bytes.subarray(REQUEST_MAGIC.length));
  const reader = new BufferReader(body);
  const finalizationData = decodeFinalizationData(reader);
  if (!reader.isEmpty()) {
    throw new Error('Trailing bytes in finalization request.');
  }
  return { withdrawalIndex, finalizationData };
}

/** Parse the `request` field of an {@link ExportedFinalizationRequest}. */
export function decodeFinalizationRequestHex(request: Hex): WithdrawalFinalizationRequest {
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(request)) {
    throw new Error('Finalization request must be a hex byte string.');
  }
  return decodeFinalizationRequest(Buffer.from(request.slice(2), 'hex'));
}
