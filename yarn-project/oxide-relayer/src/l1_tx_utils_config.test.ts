import { describe, expect, it } from '@jest/globals';

import type { RunConfig } from './cli/config.js';
import { deriveRelayerL1TxUtilsConfig } from './l1_tx_utils_config.js';

const baseConfig = {
  gasSafetyMultiplier: 1.25,
  l1TxTimeoutMs: 60_000,
  l1MaxSpeedUpAttempts: 0,
  l1MinPriorityFeePerGasGwei: 0,
  l1CancelTxOnTimeout: true,
} as RunConfig;

describe('deriveRelayerL1TxUtilsConfig', () => {
  it('maps the default posture: no speed-up bumps, cancel a stuck tx after the timeout', () => {
    const config = { ...baseConfig, maxFeePerGas: 42_000_000_000n } as RunConfig;

    // maxGwei sits 2.5x above the operator cap so a timeout cancellation's bumped price is never clamped into an
    // underpriced replacement; sweep pricing itself is capped at 42 gwei by the profitability path.
    expect(deriveRelayerL1TxUtilsConfig(config)).toEqual({
      maxSpeedUpAttempts: 0,
      txTimeoutMs: 60_000,
      cancelTxOnTimeout: true,
      minimumPriorityFeePerGas: 0,
      priorityFeeRetryBumpPercentage: 0,
      stallTimeMs: 0,
      gasLimitBufferPercentage: 25,
      maxGwei: 105,
    });
  });

  it('leaves upstream re-pricing knobs alone when speed-ups are enabled', () => {
    const config = { ...baseConfig, l1MaxSpeedUpAttempts: 2, l1MinPriorityFeePerGasGwei: 1.5 } as RunConfig;

    const out = deriveRelayerL1TxUtilsConfig(config);
    expect(out.maxSpeedUpAttempts).toBe(2);
    expect(out.minimumPriorityFeePerGas).toBe(1.5);
    expect(out.priorityFeeRetryBumpPercentage).toBeUndefined();
    expect(out.stallTimeMs).toBeUndefined();
  });

  it('preserves a fractional-gwei fee cap', () => {
    const config = {
      ...baseConfig,
      gasSafetyMultiplier: 1,
      maxFeePerGas: 500_000_000n, // 0.5 gwei; truncation to 0 would disable the L1TxUtils clamp
    } as RunConfig;

    expect(deriveRelayerL1TxUtilsConfig(config).maxGwei).toBe(1.25);
  });
});
