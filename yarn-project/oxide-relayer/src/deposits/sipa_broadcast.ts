import { EthAddress } from '@aztec/aztec.js/addresses';
import { FunctionSelector } from '@aztec/stdlib/abi';
import type { Tx } from '@aztec/stdlib/tx';

import { decodeIntentPayload } from '@oxide/l1-contracts';
import { SIPA_INTENT_BROADCAST_EVENT_CALLDATA_FIELDS, unpackIntentPayload } from '@oxide/oxide-lib/intent_payload.js';

import type { Hex } from 'viem';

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

export function extractSipaBroadcasts(tx: Tx, selector: FunctionSelector): BroadcastSIPA[] {
  const selectorField = selector.toField();
  const broadcasts: BroadcastSIPA[] = [];
  for (const { values } of tx.publicFunctionCalldata) {
    if (values.length !== SIPA_INTENT_BROADCAST_EVENT_CALLDATA_FIELDS) {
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
