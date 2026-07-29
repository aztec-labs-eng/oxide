import type { L1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';

import type { RunConfig } from './cli/config.js';

/**
 * A cancellation must be allowed to price above the operator's fee cap -- with `maxGwei` at the cap exactly,
 * a sweep sent at the cap could never be cancelled. 2.5x covers the 150% bump L1TxUtils puts on cancellations.
 */
const CANCELLATION_FEE_HEADROOM = 2.5;

/**
 * L1 tx monitor policy from the operator config. Speed-ups are disabled outright: a submission stays at its
 * quoted price so the profitability evaluation holds; a stuck tx is instead cancelled on timeout and re-quoted
 * through a fresh profitability check on the next cycle.
 */
export function deriveRelayerL1TxUtilsConfig(config: RunConfig): Partial<L1TxUtilsConfig> {
  const out: Partial<L1TxUtilsConfig> = {
    maxSpeedUpAttempts: 0,
    priorityFeeRetryBumpPercentage: 0,
    stallTimeMs: 0,
    txTimeoutMs: config.l1TxTimeoutMs,
    cancelTxOnTimeout: config.l1CancelTxOnTimeout,
    minimumPriorityFeePerGas: config.l1MinPriorityFeePerGasGwei,
    gasLimitBufferPercentage: Math.max(0, Math.round((config.gasSafetyMultiplier - 1) * 100)),
  };
  if (config.maxFeePerGas !== undefined) {
    out.maxGwei = (Number(config.maxFeePerGas) / 1e9) * CANCELLATION_FEE_HEADROOM;
  }
  return out;
}
