import { describe, expect, it } from '@jest/globals';

import type { RunConfig } from './cli/config.js';
import { RELAYER_V1_L1_TX_UTILS_CONFIG, deriveRelayerL1TxUtilsConfig } from './l1_tx_utils_config.js';

describe('deriveRelayerL1TxUtilsConfig', () => {
  it('disables speed-up bumps but cancels a stuck tx after 5 L1 blocks, for v1 profitability alignment', () => {
    expect(RELAYER_V1_L1_TX_UTILS_CONFIG).toEqual({
      maxSpeedUpAttempts: 0,
      txTimeoutMs: 60_000,
      cancelTxOnTimeout: true,
      priorityFeeRetryBumpPercentage: 0,
      stallTimeMs: 0,
      // Pinned to 0 against the L1TxUtils default of 20, which would silently inflate every break-even floor.
      gasLimitBufferPercentage: 0,
    });
  });

  it('maps the fee cap on top of v1 monitoring policy, with cancellation headroom above it', () => {
    const config = { maxFeePerGas: 42_000_000_000n } as RunConfig;

    // maxGwei sits 2.5x above the operator cap so a timeout cancellation's bumped price is never clamped into an
    // underpriced replacement; sweep pricing itself is capped at 42 gwei by the profitability path.
    expect(deriveRelayerL1TxUtilsConfig(config)).toEqual({
      ...RELAYER_V1_L1_TX_UTILS_CONFIG,
      maxGwei: 105,
    });
  });

  it('preserves a fractional-gwei fee cap', () => {
    const config = {
      maxFeePerGas: 500_000_000n, // 0.5 gwei; truncation to 0 would disable the L1TxUtils clamp
    } as RunConfig;

    expect(deriveRelayerL1TxUtilsConfig(config).maxGwei).toBe(1.25);
  });
});
