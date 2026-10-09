import { AztecAddress, type EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';
import {
  type ExportedFinalizationRequest,
  decodeFinalizationRequestHex,
  encodeFinalizationRequest,
} from '@oxide/oxide-lib/withdrawal_finalization_request.js';

import { type L1OperationBroadcaster, broadcastL1Operation } from './broadcaster_calls.js';
import type { ChainDataSource } from './chain_data_source.js';
import { type WithdrawalInTx, verifyWithdrawalInTx } from './withdrawal_in_tx.js';

/**
 * The parameters of the call that broadcasts the finalization request of a withdrawal. The builders below set the other
 * fields of the L1 operation: the request as calldata, and the `MessageInOutbox` condition.
 */
export interface FinalizationRequestBroadcastParams {
  /** The Broadcaster that the initiation tx calls. */
  broadcaster: L1OperationBroadcaster;
  /** The portal that releases the withdrawal. The L1 operation targets it. */
  portal: EthAddress;
  /** The token that the withdrawal's executor pays the relayer tip in. */
  payoutToken: EthAddress;
}

/**
 * The L1 operation that carries the finalization request. Any relayer can execute it when the withdrawal message is in
 * the outbox. Its calldata is the request, not the portal call: the relayer builds the portal call from the request.
 */
export function buildFinalizationRequestOperation(
  { portal, payoutToken }: FinalizationRequestBroadcastParams,
  finalizationData: WithdrawalFinalizationData,
): BroadcastL1Operation {
  return {
    target: portal,
    payoutToken,
    calldata: encodeFinalizationRequest(finalizationData),
    condition: L1OperationCondition.messageInOutbox(),
  };
}

/**
 * The Broadcaster call that broadcasts the request. Put it in the initiation tx: a relayer verifies a request against
 * the tx that broadcast it.
 */
export function buildFinalizationRequestCall(
  params: FinalizationRequestBroadcastParams,
  finalizationData: WithdrawalFinalizationData,
): ContractFunctionInteraction {
  return broadcastL1Operation(params.broadcaster, buildFinalizationRequestOperation(params, finalizationData));
}

/** Hand a withdrawal of `l2Token` to a finalizer offchain, for example one without the owner's keys. */
export function exportFinalizationRequest(
  withdrawal: WithdrawalInTx,
  l2Token: AztecAddress,
): ExportedFinalizationRequest {
  const request = encodeFinalizationRequest(withdrawal.finalizationData);
  return { txHash: withdrawal.txHash.toString(), l2Token: l2Token.toString(), request: `0x${request.toString('hex')}` };
}

/** Read back an exported finalization request, and verify it against its initiation tx. */
export async function importFinalizationRequest(args: {
  chain: Pick<ChainDataSource, 'getTxEffect'>;
  portal: PortalDomain;
  exported: ExportedFinalizationRequest;
}): Promise<WithdrawalInTx> {
  const l2Token = AztecAddress.fromStringUnsafe(args.exported.l2Token);
  if (!l2Token.equals(args.portal.l2Token)) {
    throw new Error(`Finalization request belongs to token ${l2Token}, not ${args.portal.l2Token}.`);
  }
  const withdrawal = {
    txHash: TxHash.fromString(args.exported.txHash),
    finalizationData: decodeFinalizationRequestHex(args.exported.request),
  };
  await verifyWithdrawalInTx(args.chain, args.portal, withdrawal);
  return withdrawal;
}
