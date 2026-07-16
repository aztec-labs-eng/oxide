import { EthAddress } from '@aztec/aztec.js/addresses';
import { type EventMetadataDefinition, EventSelector, FunctionSelector } from '@aztec/stdlib/abi';
import type { Tx } from '@aztec/stdlib/tx';

import {
  L1_OPERATION_BROADCAST_TIERS,
  L1_OPERATION_EVENT_PREFIX_FIELDS,
  decodeL1OperationCalldata,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type Hex, encodePacked, keccak256 } from 'viem';

/**
 * Recovers broadcast L1 operations from a tx's public call arguments. The `L1Operation` public log carries no
 * payload; the payload is the calldata of the enqueued `l1_operation_event()` call, which the node only holds
 * until the tx finalizes.
 */

/** One expected calldata length per broadcast size tier. */
const L1_OPERATION_EVENT_CALLDATA_LENS = new Set(
  L1_OPERATION_BROADCAST_TIERS.map(tier => L1_OPERATION_EVENT_PREFIX_FIELDS + tier.fields),
);

export interface BroadcastL1Operation {
  target: EthAddress;
  payoutToken: EthAddress;
  calldata: Buffer;
}

export function l1OperationEventSelector(): Promise<FunctionSelector> {
  return FunctionSelector.fromSignature('l1_operation_event()');
}

export async function l1OperationEventMetadata(): Promise<EventMetadataDefinition> {
  return {
    abiType: { kind: 'struct', fields: [], path: 'SIPABroadcaster::L1Operation' },
    eventSelector: await EventSelector.fromSignature('L1Operation()'),
    fieldNames: [],
  };
}

/** Malformed candidates (e.g. a garbage byte length) are skipped. */
export function extractL1Operations(tx: Tx, selector: FunctionSelector): BroadcastL1Operation[] {
  const selectorField = selector.toField();
  const operations: BroadcastL1Operation[] = [];
  for (const { values } of tx.publicFunctionCalldata) {
    if (!L1_OPERATION_EVENT_CALLDATA_LENS.has(values.length)) {
      continue;
    }
    const [calldataSelector, target, payoutToken, bytesLen, ...l1Calldata] = values;
    if (!calldataSelector.equals(selectorField)) {
      continue;
    }
    try {
      operations.push({
        target: EthAddress.fromField(target),
        payoutToken: EthAddress.fromField(payoutToken),
        calldata: decodeL1OperationCalldata(Number(bytesLen.toBigInt()), l1Calldata),
      });
    } catch {
      continue;
    }
  }
  return operations;
}

/** Content hash keying the work item, so rebroadcasts of the same operation collapse into one row. */
export function computeL1OperationId(operation: BroadcastL1Operation): Hex {
  return keccak256(
    encodePacked(
      ['address', 'address', 'bytes'],
      [
        operation.target.toString() as Hex,
        operation.payoutToken.toString() as Hex,
        `0x${operation.calldata.toString('hex')}` as Hex,
      ],
    ),
  );
}
