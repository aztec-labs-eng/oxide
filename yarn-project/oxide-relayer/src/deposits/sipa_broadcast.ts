import { EthAddress } from '@aztec/aztec.js/addresses';
import { FunctionSelector } from '@aztec/stdlib/abi';
import type { Tx } from '@aztec/stdlib/tx';

import { decodeIntentPayload } from '@oxide/l1-contracts';
import {
  SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS,
  SIPA_INTENT_BROADCAST_TIERS,
  unpackIntentPayload,
} from '@oxide/oxide-lib/intent_payload.js';

import type { Hex } from 'viem';

/** One expected calldata length per broadcast payload tier. */
const SIPA_INTENT_BROADCAST_EVENT_CALLDATA_LENS = new Set(
  SIPA_INTENT_BROADCAST_TIERS.map(tier => SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS + tier.fields),
);

/**
 * A SIPA broadcast recovered from a tx's public call arguments. The `SIPABroadcast` public log carries no payload; the
 * payload is the calldata of the enqueued `sipa_broadcast_event()` call, which the node only holds until the tx
 * finalizes. The metadata fields let the relayer predict the SIPA address; the opaque `(intentData, proofs)` is what it
 * sweeps with. The relayer never decodes the intent — the SIPA implementation does, on-chain.
 */
export interface BroadcastSIPA {
  implementation: EthAddress;
  recoveryAddress: EthAddress;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
  resweepable: boolean;
  intentData: Hex;
  proofs: Hex;
}

export function sipaBroadcastEventSelector(): Promise<FunctionSelector> {
  return FunctionSelector.fromSignature('sipa_broadcast_event()');
}

/** Malformed candidates (a garbage byte length, or a payload that is not a valid `(intentData, proofs)` frame) are skipped. */
export function extractSipaBroadcasts(tx: Tx, selector: FunctionSelector): BroadcastSIPA[] {
  const selectorField = selector.toField();
  const broadcasts: BroadcastSIPA[] = [];
  for (const { values } of tx.publicFunctionCalldata) {
    if (!SIPA_INTENT_BROADCAST_EVENT_CALLDATA_LENS.has(values.length)) {
      continue;
    }
    const [
      calldataSelector,
      implementation,
      recoveryAddress,
      depositPool,
      depositFeeStore,
      resweepable,
      bytesLen,
      ...payloadFields
    ] = values;
    if (!calldataSelector.equals(selectorField)) {
      continue;
    }
    try {
      const payload = unpackIntentPayload(Number(bytesLen.toBigInt()), payloadFields);
      const { intentData, proofs } = decodeIntentPayload(`0x${payload.toString('hex')}` as Hex);
      broadcasts.push({
        implementation: EthAddress.fromField(implementation),
        recoveryAddress: EthAddress.fromField(recoveryAddress),
        depositPool: EthAddress.fromField(depositPool),
        depositFeeStore: EthAddress.fromField(depositFeeStore),
        resweepable: resweepable.toBigInt() === 1n,
        intentData,
        proofs,
      });
    } catch {
      continue;
    }
  }
  return broadcasts;
}
