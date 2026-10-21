import type { EthAddress } from '@aztec-labs/aztec.js/addresses';

import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import type { Hex } from 'viem';

/** Where the L1 operation of a refund goes, and the token that the refund's executor pays the relayer tip in. */
export interface RefundBroadcastParams {
  /** The portal that releases the refund. */
  portal: EthAddress;
  /**
   * The withdrawal subsidy that the refund's executor created. When it is given, the L1 operation targets it: the
   * subsidy forwards the refund to the portal and pays the relayer's gas. Without it, the L1 operation targets the
   * portal, and no subsidy pays the relayer.
   */
  withdrawalSubsidy?: EthAddress;
  payoutToken: EthAddress;
}

/**
 * The L1 operation of a refund. `calldata` is the portal calldata of the refund, as `atlatl` builds it. Any relayer
 * can execute the operation at once, because the refund proof and the TEE signature are in the calldata.
 */
export function buildRefundOperation(
  { portal, withdrawalSubsidy, payoutToken }: RefundBroadcastParams,
  calldata: Hex,
): BroadcastL1Operation {
  return {
    target: withdrawalSubsidy ?? portal,
    payoutToken,
    calldata: Buffer.from(calldata.slice(2), 'hex'),
    condition: L1OperationCondition.immediate(),
  };
}
