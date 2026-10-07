import type { EthAddress } from '@aztec/foundation/eth-address';

import { encodeWithdrawalBroadcast } from '@oxide/l1-contracts';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import type { Hex } from 'viem';

/**
 * The deployment that settles an exit: its withdrawal subsidy and the token that the portal pays out. The withdrawal
 * subsidy has the portal's withdraw and refund functions. It forwards the call to the portal and pays the relayer's
 * transaction gas, so a relayer settles an exit through it, not through the portal.
 */
export interface ExitDeployment {
  withdrawalSubsidy: EthAddress;
  payoutToken: EthAddress;
}

/**
 * The broadcast of a withdrawal, for the burn tx that sends it. It carries no withdrawal fields: the relayer rebuilds
 * the `withdraw` calldata once the burn's message is in the Outbox.
 */
export function withdrawalBroadcastOperation({ withdrawalSubsidy, payoutToken }: ExitDeployment): BroadcastL1Operation {
  return {
    target: withdrawalSubsidy,
    payoutToken,
    calldata: Buffer.from(encodeWithdrawalBroadcast().slice(2), 'hex'),
    condition: L1OperationCondition.messageInOutbox(),
  };
}

/** The broadcast of a refund. `calldata` is the portal calldata of the refund, as `atlatl` builds it. */
export function refundBroadcastOperation(
  { withdrawalSubsidy, payoutToken }: ExitDeployment,
  calldata: Hex,
): BroadcastL1Operation {
  return {
    target: withdrawalSubsidy,
    payoutToken,
    calldata: Buffer.from(calldata.slice(2), 'hex'),
    condition: L1OperationCondition.immediate(),
  };
}
