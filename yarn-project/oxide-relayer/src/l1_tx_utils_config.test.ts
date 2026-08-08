import { describe, expect, it } from '@jest/globals';

import { RELAYER_V1_L1_TX_UTILS_CONFIG } from './l1_tx_utils_config.js';

describe('RELAYER_V1_L1_TX_UTILS_CONFIG', () => {
  // `gasLimitBufferPercentage` and `maxGwei` are the two keys L1TxUtils defaults on its own (20 and 2000). Both are
  // pinned here so the relayer states them rather than inheriting them, and dropping either would change submission
  // economics silently.
  it('disables speed-up bumps, cancels a stuck tx after 5 L1 blocks, and pins the L1TxUtils gas defaults', () => {
    expect(RELAYER_V1_L1_TX_UTILS_CONFIG).toEqual({
      maxSpeedUpAttempts: 0,
      txTimeoutMs: 60_000,
      cancelTxOnTimeout: true,
      priorityFeeRetryBumpPercentage: 0,
      stallTimeMs: 0,
      gasLimitBufferPercentage: 0,
      maxGwei: 2000,
    });
  });
});
