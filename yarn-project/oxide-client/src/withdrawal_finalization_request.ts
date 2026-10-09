import { AztecAddress, type EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';
import {
  type ExportedFinalizationRequest,
  type WithdrawalFinalizationRequest,
  decodeExportedFinalizationRequest,
  encodeFinalizationRequest,
} from '@oxide/oxide-lib/withdrawal_finalization_request.js';

import { type L1OperationBroadcaster, broadcastL1Operation } from './broadcaster_calls.js';
import type { ChainDataSource } from './chain_data_source.js';
import { type WithdrawalInTx, verifyWithdrawalInTx } from './withdrawal_in_tx.js';

/** Where to broadcast a finalization request: the Broadcaster, the portal, and the token the relayer is paid in. */
export interface FinalizationRequestTarget {
  broadcaster: L1OperationBroadcaster;
  portal: EthAddress;
  payoutToken: EthAddress;
}

/** The L1 operation that asks relayers to finalize a withdrawal, once its message is in the outbox. */
export function finalizationRequestOperation(
  target: Omit<FinalizationRequestTarget, 'broadcaster'>,
  request: WithdrawalFinalizationRequest,
): BroadcastL1Operation {
  return {
    target: target.portal,
    payoutToken: target.payoutToken,
    calldata: encodeFinalizationRequest(request),
    condition: L1OperationCondition.messageInOutbox(),
  };
}

/**
 * The Broadcaster call that broadcasts the request. Put it in the initiation tx: a relayer verifies a request against
 * the tx that broadcast it.
 */
export function finalizationRequestCall(
  target: FinalizationRequestTarget,
  request: WithdrawalFinalizationRequest,
): ContractFunctionInteraction {
  return broadcastL1Operation(target.broadcaster, finalizationRequestOperation(target, request));
}

/** Hand a withdrawal of `l2Token` to a finalizer offchain, for example one without the owner's keys. */
export function exportFinalizationRequest(
  withdrawal: WithdrawalInTx,
  l2Token: AztecAddress,
): ExportedFinalizationRequest {
  const request = encodeFinalizationRequest(withdrawal);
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
    ...decodeExportedFinalizationRequest(args.exported.request),
  };
  await verifyWithdrawalInTx(args.chain, args.portal, withdrawal);
  return withdrawal;
}
