import { TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import type { L1TxState } from '@aztec/ethereum/l1-tx-utils';

import { describe, expect, it } from '@jest/globals';

import { isMinedSuccess, minedTxWasCancellation } from './l1_tx_state.js';

const SWEEP_HASH = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CANCEL_HASH = '0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

function minedState(minedHash: string): L1TxState {
  return {
    status: TxUtilsState.MINED,
    txHashes: [SWEEP_HASH],
    cancelTxHashes: [CANCEL_HASH],
    receipt: { status: 'success', transactionHash: minedHash },
  } as unknown as L1TxState;
}

describe('isMinedSuccess', () => {
  it('accepts the intended tx mining successfully', () => {
    expect(isMinedSuccess(minedState(SWEEP_HASH))).toBe(true);
  });

  it('rejects a mined timeout cancellation, whatever the hash casing', () => {
    // The cancel is a successful self-transfer that consumed the nonce; treating it as success would let a
    // deposit submitter retire a non-resweepable SIPA with its balance stranded.
    const state = minedState(CANCEL_HASH.toLowerCase());
    expect(minedTxWasCancellation(state)).toBe(true);
    expect(isMinedSuccess(state)).toBe(false);
  });

  it('treats MINED without a receipt as ambiguous', () => {
    const state = { ...minedState(SWEEP_HASH), receipt: undefined } as L1TxState;
    expect(isMinedSuccess(state)).toBe(false);
    expect(minedTxWasCancellation(state)).toBe(false);
  });
});
