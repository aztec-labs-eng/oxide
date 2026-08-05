import type { EthAddress } from '@aztec/aztec.js/addresses';

import { OperationExecutorAbi } from '@oxide/l1-contracts';

import { type Hex, encodeFunctionData } from 'viem';

/**
 * Payment floor pinned into wrapped submissions: any positive payout satisfies it, a zero payout reverts.
 * The executor sweeps its whole payout-token balance to the caller, so the assertion "this tx pays us"
 * happens on-chain instead of in a relayer-side pricing engine.
 */
export const EXECUTOR_MIN_PAYOUT = 1n;

export interface ExecutorCallParams {
  /** OperationExecutor deployment the call executes through. */
  executor: EthAddress;
  /** Inner call target. */
  target: EthAddress | Hex;
  /** Inner calldata. */
  data: Hex;
  /** Token the payout assertion and sweep-to-caller run on. */
  payoutToken: EthAddress;
  /** Payment floor; defaults to {@link EXECUTOR_MIN_PAYOUT}. */
  minPayout?: bigint;
}

/** The L1 transaction target + calldata of an executor-wrapped call. */
export interface ExecutorCall {
  to: Hex;
  data: Hex;
}

/**
 * Wrap an inner call in `OperationExecutor.execute(target, data, payoutToken, minPayout)`. The executor calls
 * the target, requires its own `payoutToken` balance to reach `minPayout`, and sweeps the balance to
 * `msg.sender` (the relayer's signer EOA).
 */
export function buildExecutorCall(params: ExecutorCallParams): ExecutorCall {
  return {
    to: params.executor.toString() as Hex,
    data: encodeFunctionData({
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [
        params.target.toString() as Hex,
        params.data,
        params.payoutToken.toString() as Hex,
        params.minPayout ?? EXECUTOR_MIN_PAYOUT,
      ],
    }),
  };
}
