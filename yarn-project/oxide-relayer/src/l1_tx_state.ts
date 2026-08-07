import { TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import type { L1TxState } from '@aztec/ethereum/l1-tx-utils';

/**
 * The monitor persists MINED with a success receipt even when the mined tx is its own timeout cancellation.
 * A cancellation means the intended tx did not land.
 */
export function minedTxWasCancellation(state: L1TxState): boolean {
  const mined = state.receipt?.transactionHash?.toLowerCase();
  return mined !== undefined && state.cancelTxHashes.some(hash => hash.toLowerCase() === mined);
}

/** The intended tx (original or a speed-up re-price of it) mined with a success receipt. */
export function isMinedSuccess(state: L1TxState): boolean {
  if (state.status !== TxUtilsState.MINED) {
    return false;
  }
  // An UnknownMinedTxError path persists MINED with no receipt; treat that as ambiguous (retry) to be safe.
  return state.receipt?.status === 'success' && !minedTxWasCancellation(state);
}
