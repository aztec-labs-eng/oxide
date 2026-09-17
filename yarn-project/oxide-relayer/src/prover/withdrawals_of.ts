import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { WithdrawalsOf } from '@oxide/atlatl-oxide/prover_claim/adaptor.js';
import { decodeWithdrawalOperation } from '@oxide/l1-contracts';
import { L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';
import type { WithdrawalRecord } from '@oxide/oxide-lib/types.js';

import type { StateStore } from '../state/types.js';

/**
 * Re-find a burn tx's withdrawals in the relayer's own store: a withdrawal broadcast carries the whole record,
 * and discovered rows are never deleted. A prover that starts after a burn, or that loses its database, never
 * sees those withdrawals and so cannot claim their tips — the withdrawals themselves are unaffected.
 */
export function withdrawalsFromStore(
  store: StateStore,
  sipaBroadcaster: AztecAddress,
  pool: EthAddress,
): WithdrawalsOf {
  return async txHash => {
    const operations = await store.listL1OperationsForL2Tx(sipaBroadcaster, txHash.toString());
    const withdrawals: WithdrawalRecord[] = [];
    for (const operation of operations) {
      if (operation.condition.kind !== L1OperationConditionKind.MessageInOutbox) {
        continue;
      }
      if (!operation.target.equals(pool)) {
        continue;
      }
      try {
        withdrawals.push(decodeWithdrawalOperation(operation.calldata).withdrawal);
      } catch {
        // Anyone can broadcast calldata the Pool would reject; it claims nothing, so it is skipped.
      }
    }
    return withdrawals;
  };
}
