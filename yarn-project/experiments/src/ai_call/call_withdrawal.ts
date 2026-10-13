import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { WithdrawOperation } from '@oxide/oxide-client/l2_operations.js';
import type { FinalizationRequestBroadcastParams } from '@oxide/oxide-client/withdrawal_finalization_request.js';
import { plainWithdrawalExecutorAmount } from '@oxide/oxide-lib/plain_withdrawal.js';

import { type CallPayload, buildCallPayload } from './call_payload.js';

export interface CallWithdrawalArgs {
  from: AztecAddress;
  /** The deployment's `CallExecutor`. */
  executor: EthAddress;
  /** A payload that the verifier approved for this executor and this amount. */
  payload: CallPayload;
  amount: bigint;
  proverTip: bigint;
  /** With these params, the initiation tx broadcasts the finalization request, and a relayer can finalize it. */
  finalizationRequestBroadcastParams?: FinalizationRequestBroadcastParams;
  authwitNonce?: Fr;
}

/**
 * The withdrawal that runs an approved call through the `CallExecutor`. Pass `operation` to `submit`, which commits the
 * L2 withdrawal to `executor` and to `userPayloadHash`, and broadcasts the payload in the finalization request.
 */
export function buildCallWithdrawal(args: CallWithdrawalArgs): { operation: WithdrawOperation; userPayloadHash: Fr } {
  const { userPayload, userPayloadHash } = buildCallPayload(
    args.payload,
    plainWithdrawalExecutorAmount(args.amount, args.proverTip),
  );
  return {
    operation: {
      kind: 'withdraw',
      from: args.from,
      executor: args.executor,
      userPayload,
      amount: args.amount,
      proverTip: args.proverTip,
      finalizationRequestBroadcastParams: args.finalizationRequestBroadcastParams,
      authwitNonce: args.authwitNonce,
    },
    userPayloadHash,
  };
}
