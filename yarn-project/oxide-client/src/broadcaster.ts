import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { Wallet } from '@aztec/aztec.js/wallet';

import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { packBytesToFields } from '@oxide/oxide-lib/field_bytes.js';
import { type BroadcastL1Operation, encodeL1OperationCalldata } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { L1_OPERATION_CALLDATA_FIELDS_2K } from '@oxide/oxide-lib/oxide_constants.gen.js';

/**
 * Register the Broadcaster with the wallet's PXE and return a handle to it.
 */
export async function registerBroadcaster(
  node: AztecNode,
  wallet: Wallet,
  broadcaster: AztecAddress,
): Promise<BroadcasterContract> {
  const instance = await node.getContract(broadcaster);
  if (!instance) {
    throw new Error(`Broadcaster instance not found at ${broadcaster.toString()}`);
  }
  await wallet.registerContract(instance, BroadcasterContract.artifact);
  return BroadcasterContract.at(broadcaster, wallet);
}

/** Broadcast an L1 operation in the smallest size tier that fits its calldata. */
export function broadcastL1Operation(
  broadcaster: BroadcasterContract,
  operation: BroadcastL1Operation,
): ContractFunctionInteraction {
  const { tier, bytesLen, fields } = encodeL1OperationCalldata(operation.calldata);
  return broadcaster.methods[tier.method](
    operation.target,
    operation.payoutToken,
    bytesLen,
    fields,
    operation.condition,
  );
}

export function broadcastL1OperationPair(
  broadcaster: BroadcasterContract,
  operations: readonly [BroadcastL1Operation, BroadcastL1Operation],
): ContractFunctionInteraction {
  if (operations.length !== 2) {
    throw new Error('A paired broadcast requires exactly two operations.');
  }
  const fields = operations.map(operation => packBytesToFields(operation.calldata, L1_OPERATION_CALLDATA_FIELDS_2K));
  return broadcaster.methods.broadcast_l1_operation_pair_2k(
    operations.map(operation => operation.target),
    operations.map(operation => operation.payoutToken),
    operations.map(operation => operation.calldata.length),
    fields,
    operations.map(operation => operation.condition),
  );
}
