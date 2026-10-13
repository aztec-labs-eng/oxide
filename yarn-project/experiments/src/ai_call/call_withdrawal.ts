import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/foundation/curves/bn254';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { encodeWithdrawalBroadcast } from '@oxide/l1-contracts/oxide_portal.js';
import type { Operation } from '@oxide/oxide-client/l2_operations.js';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { plainWithdrawalExecutorAmount } from '@oxide/oxide-lib/plain_withdrawal.js';

import { type CallPayload, buildCallPayload } from './call_payload.js';

export interface CallWithdrawalArgs {
  from: AztecAddress;
  /** The deployment's `CallExecutor`. */
  executor: EthAddress;
  portal: EthAddress;
  /** The portal asset. The release broadcast pays out in it. */
  asset: EthAddress;
  /** A payload that the verifier approved for this executor and this amount. */
  payload: CallPayload;
  amount: bigint;
  proverTip: bigint;
  /** The portal's `FPC_FUNDING_CUT`, which it takes before it pays the executor. */
  fpcFundingCut: bigint;
  meta?: Fr[];
  authwitNonce?: Fr;
}

export interface CallWithdrawal {
  /** Pass in `submit`'s `operations`. It commits the L2 withdrawal to `executor` and to `userPayloadHash`. */
  operation: Extract<Operation, { kind: 'withdraw' }>;
  userPayload: Buffer;
  userPayloadHash: Fr;
  /**
   * Broadcast it in the same tx. It carries the user payload, which the burn does not publish, so a relayer that
   * allows `executor` can finalize the withdrawal.
   */
  release: BroadcastL1Operation;
}

/** The release broadcast of a withdrawal through an executor whose user payload the burn does not publish. */
export function payloadReleaseBroadcast(
  portal: EthAddress,
  asset: EthAddress,
  userPayload: Buffer,
): BroadcastL1Operation {
  return {
    target: portal,
    payoutToken: asset,
    calldata: Buffer.from(encodeWithdrawalBroadcast(`0x${userPayload.toString('hex')}`).slice(2), 'hex'),
    condition: L1OperationCondition.messageInOutbox(),
  };
}

/** The withdrawal that runs an approved call through the `CallExecutor`. */
export function buildCallWithdrawal(args: CallWithdrawalArgs): CallWithdrawal {
  const executorAmount = plainWithdrawalExecutorAmount(args.amount, args.proverTip, args.fpcFundingCut, false);
  const { userPayload, userPayloadHash } = buildCallPayload(args.payload, executorAmount);
  return {
    operation: {
      kind: 'withdraw',
      from: args.from,
      executor: args.executor,
      userPayload,
      amount: args.amount,
      proverTip: args.proverTip,
      meta: args.meta,
      authwitNonce: args.authwitNonce,
    },
    userPayload,
    userPayloadHash,
    release: payloadReleaseBroadcast(args.portal, args.asset, userPayload),
  };
}
