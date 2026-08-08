import type { L1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';

import type { RunConfig } from './cli/config.js';

/** No fee-bump retries; a stuck tx is cancelled outright rather than resubmitted at a higher price. */
export const RELAYER_V1_L1_TX_UTILS_CONFIG: Partial<L1TxUtilsConfig> = {
  maxSpeedUpAttempts: 0,
  txTimeoutMs: 60_000, // 5 blocks at 12s/block
  cancelTxOnTimeout: true,
  priorityFeeRetryBumpPercentage: 0,
  stallTimeMs: 0,
  // Set explicitly because L1TxUtils defaults it to 20. An executor-routed submission prices its on-chain payout
  // floor off the gas limit, and a transaction that does not land is free behind a private mempool, so a buffer
  // buys no safety and only raises the floor a batch must clear.
  gasLimitBufferPercentage: 0,
};

/**
 * A cancellation must be allowed to price above the operator's fee cap -- with `maxGwei` at the cap exactly,
 * a sweep sent at the cap could never be cancelled. 2.5x covers the 150% bump L1TxUtils puts on cancellations.
 */
const CANCELLATION_FEE_HEADROOM = 2.5;

export function deriveRelayerL1TxUtilsConfig(config: RunConfig): Partial<L1TxUtilsConfig> {
  const out: Partial<L1TxUtilsConfig> = { ...RELAYER_V1_L1_TX_UTILS_CONFIG };
  if (config.maxFeePerGas !== undefined) {
    out.maxGwei = (Number(config.maxFeePerGas) / 1e9) * CANCELLATION_FEE_HEADROOM;
  }
  return out;
}
