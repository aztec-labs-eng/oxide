import { EthAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';
import { FunctionSelector } from '@aztec/stdlib/abi';
import type { Tx } from '@aztec/stdlib/tx';

import { type RegistrationSweepPayload, decodeRegistrationSweepPayload } from '@oxide/l1-contracts';
import {
  REGISTRATION_BROADCAST_EVENT_CALLDATA_FIELDS,
  unpackRegistrationPayload,
} from '@oxide/oxide-lib/registration_broadcast.js';

import type { Hex } from 'viem';

/**
 * Recovers registration SIPA broadcasts from a tx's public call arguments. The `RegistrationSIPA` public log
 * carries no payload; the payload is the calldata of the enqueued `registration_sipa_event()` call, which the
 * node only holds until the tx finalizes. The five plain fields let the relayer predict the SIPA address; the
 * abi-encoded sweep payload carries the four arguments the plain fields cannot.
 */
export interface BroadcastRegistrationSIPA {
  recipientCommitment: Fr;
  recoveryAddress: EthAddress;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
  resweepable: boolean;
  sweep: RegistrationSweepPayload;
}

export function registrationSipaEventSelector(): Promise<FunctionSelector> {
  return FunctionSelector.fromSignature('registration_sipa_event()');
}

/** Malformed candidates (e.g. a garbage byte length, or a payload that is not a valid sweep encoding) are skipped. */
export function extractRegistrationBroadcasts(tx: Tx, selector: FunctionSelector): BroadcastRegistrationSIPA[] {
  const selectorField = selector.toField();
  const broadcasts: BroadcastRegistrationSIPA[] = [];
  for (const { values } of tx.publicFunctionCalldata) {
    if (values.length !== REGISTRATION_BROADCAST_EVENT_CALLDATA_FIELDS) {
      continue;
    }
    const [
      calldataSelector,
      recipientCommitment,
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
      const payload = unpackRegistrationPayload(Number(bytesLen.toBigInt()), payloadFields);
      broadcasts.push({
        recipientCommitment,
        recoveryAddress: EthAddress.fromField(recoveryAddress),
        depositPool: EthAddress.fromField(depositPool),
        depositFeeStore: EthAddress.fromField(depositFeeStore),
        resweepable: resweepable.toBigInt() === 1n,
        sweep: decodeRegistrationSweepPayload(`0x${payload.toString('hex')}` as Hex),
      });
    } catch {
      continue;
    }
  }
  return broadcasts;
}
