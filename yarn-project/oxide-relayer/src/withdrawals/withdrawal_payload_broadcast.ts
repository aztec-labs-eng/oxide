import { Fr } from '@aztec/aztec.js/fields';
import { FunctionSelector } from '@aztec/stdlib/abi';
import type { Tx } from '@aztec/stdlib/tx';

import {
  WITHDRAWAL_PAYLOAD_BROADCAST_TIERS,
  WITHDRAWAL_PAYLOAD_EVENT_PREFIX_FIELDS,
  decodeWithdrawalPayload,
} from '@oxide/oxide-lib/withdrawal_payload.js';

/** One decoded payload candidate from a SIPABroadcaster public call. */
export interface BroadcastWithdrawalPayload {
  contentHash: Fr;
  payloadType: number;
  payloadHash: Fr;
  payload: Buffer;
}

const WITHDRAWAL_PAYLOAD_EVENT_CALLDATA_LENS = new Set(
  WITHDRAWAL_PAYLOAD_BROADCAST_TIERS.map(tier => WITHDRAWAL_PAYLOAD_EVENT_PREFIX_FIELDS + tier.fields),
);

export function withdrawalPayloadEventSelector(): Promise<FunctionSelector> {
  return FunctionSelector.fromSignature('withdrawal_payload_event(Field,u8)');
}

/** Extracts valid payload candidates. Malformed call-data candidates are ignored. */
export function extractWithdrawalPayloads(tx: Tx, selector: FunctionSelector): BroadcastWithdrawalPayload[] {
  const selectorField = selector.toField();
  const payloads: BroadcastWithdrawalPayload[] = [];
  for (const { values } of tx.publicFunctionCalldata) {
    if (!WITHDRAWAL_PAYLOAD_EVENT_CALLDATA_LENS.has(values.length)) {
      continue;
    }
    const [calldataSelector, contentHash, payloadType, bytesLen, ...fields] = values;
    if (!calldataSelector.equals(selectorField)) {
      continue;
    }
    try {
      const decoded = decodeWithdrawalPayload(Number(payloadType.toBigInt()), Number(bytesLen.toBigInt()), fields);
      payloads.push({
        contentHash,
        payloadType: decoded.payloadType,
        payloadHash: decoded.userPayloadHash,
        payload: decoded.payload,
      });
    } catch {
      continue;
    }
  }
  return payloads;
}
