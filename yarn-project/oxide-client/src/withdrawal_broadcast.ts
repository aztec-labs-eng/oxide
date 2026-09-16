import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { encodeWithdrawalBroadcast } from '@oxide/l1-contracts';
import { type L1OperationBroadcaster, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { broadcastL1Operation } from './broadcaster_calls.js';

/**
 * The broadcast that hands a withdrawal to the L1-operation relayers. Pass it in `teeUnsignedInteractions`
 * alongside the burn, so the operation and the withdrawal ride the same tx: that is what pairs them.
 *
 * It broadcasts an empty `Pool.processWithdrawals` batch — `randomness` is drawn inside the circuit and the
 * subsidy context needs the Outbox witness, so the wallet knows neither. The relayer reads the burn tx's
 * published withdrawal and splices the one-entry batch in.
 */
export function buildWithdrawalBroadcast(
  broadcaster: L1OperationBroadcaster,
  args: { pool: EthAddress; portal: EthAddress; subsidyManager: EthAddress; payoutToken: EthAddress },
): ContractFunctionInteraction {
  return broadcastL1Operation(broadcaster, {
    target: args.pool,
    payoutToken: args.payoutToken,
    calldata: Buffer.from(encodeWithdrawalBroadcast(args.portal, args.subsidyManager).slice(2), 'hex'),
    condition: L1OperationCondition.messageInOutbox(),
  });
}
