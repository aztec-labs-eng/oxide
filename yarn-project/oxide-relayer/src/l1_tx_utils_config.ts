import type { L1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';

/** No fee-bump retries; a stuck tx is cancelled outright rather than resubmitted at a higher price. */
export const RELAYER_V1_L1_TX_UTILS_CONFIG: Partial<L1TxUtilsConfig> = {
  maxSpeedUpAttempts: 0,
  txTimeoutMs: 60_000, // 5 blocks at 12s/block
  cancelTxOnTimeout: true,
  priorityFeeRetryBumpPercentage: 0,
  stallTimeMs: 0,
  gasLimitBufferPercentage: 0,
};
