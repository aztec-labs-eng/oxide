import { describe, expect, it } from '@jest/globals';

import type { RunConfig } from './cli/config.js';
import { RELAYER_V1_L1_TX_UTILS_CONFIG, deriveRelayerL1TxUtilsConfig } from './l1_tx_utils.js';

describe('deriveRelayerL1TxUtilsConfig', () => {
  it('disables L1TxUtils speed-up and cancel-by-default for v1 profitability alignment', () => {
    expect(RELAYER_V1_L1_TX_UTILS_CONFIG).toEqual({
      maxSpeedUpAttempts: 0,
      cancelTxOnTimeout: false,
      priorityFeeRetryBumpPercentage: 0,
      stallTimeMs: 0,
    });
  });

  it('maps deposit gas knobs on top of v1 monitoring policy', () => {
    const config = {
      depositSubmission: {
        gasSafetyMultiplier: 1.25,
        maxFeePerGas: 42_000_000_000n,
      },
    } as RunConfig;

    expect(deriveRelayerL1TxUtilsConfig(config)).toEqual({
      ...RELAYER_V1_L1_TX_UTILS_CONFIG,
      gasLimitBufferPercentage: 25,
      maxGwei: 42,
    });
  });
});
