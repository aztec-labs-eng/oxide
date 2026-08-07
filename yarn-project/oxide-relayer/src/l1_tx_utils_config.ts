import type { L1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';

import type { RunConfig } from './cli/config.js';

/**
 * A cancellation must be allowed to price above the operator's fee cap -- with `maxGwei` at the cap exactly,
 * a sweep sent at the cap could never be cancelled. 2.5x covers the 150% bump L1TxUtils puts on cancellations.
 */
const CANCELLATION_FEE_HEADROOM = 2.5;

/**
 * L1 tx monitor policy from the operator config. The default posture (no speed-ups, 60s timeout, cancel on
 * timeout) keeps a submission at its quoted price so profitability holds; raising `l1MaxSpeedUpAttempts`
 * trades that guarantee for inclusion robustness under a moving base fee.
 */
export function deriveRelayerL1TxUtilsConfig(config: RunConfig): Partial<L1TxUtilsConfig> {
  const out: Partial<L1TxUtilsConfig> = {
    maxSpeedUpAttempts: config.l1MaxSpeedUpAttempts,
    txTimeoutMs: config.l1TxTimeoutMs,
    cancelTxOnTimeout: config.l1CancelTxOnTimeout,
    minimumPriorityFeePerGas: config.l1MinPriorityFeePerGasGwei,
    gasLimitBufferPercentage: Math.max(0, Math.round((config.gasSafetyMultiplier - 1) * 100)),
  };
  // With speed-ups disabled, zero the re-pricing knobs so the monitor never bumps a live tx; with them
  // enabled, the upstream stall/bump defaults drive the re-pricing.
  if (config.l1MaxSpeedUpAttempts === 0) {
    out.priorityFeeRetryBumpPercentage = 0;
    out.stallTimeMs = 0;
  }
  if (config.maxFeePerGas !== undefined) {
    out.maxGwei = (Number(config.maxFeePerGas) / 1e9) * CANCELLATION_FEE_HEADROOM;
  }
  return out;
}
