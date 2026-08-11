import type { L1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';

/**
 * Submission is through a private relay with revert protection, so a tx that stops being profitable is not included
 * and costs nothing. That makes a short expiry the correct response to a tx that does not land.
 *
 * No fee bumps. A speed-up resubmits the same calldata under a higher fee ceiling, which breaks the callers that price
 * an on-chain payout floor against the ceiling their tx carries.
 *
 * No cancellation. A cancellation is a plain self-transfer, so it cannot revert and revert protection cannot make it
 * free.
 *
 * `stallTimeMs` buys price headroom only; it cannot trigger a speed-up while `maxSpeedUpAttempts` is 0. It is what
 * `getGasPrice` uses to size the base-fee growth it builds into `maxFeePerGas`, so it must cover the expiry window or
 * the tx stops being includable part-way through it.
 */
export const RELAYER_V1_L1_TX_UTILS_CONFIG: Partial<L1TxUtilsConfig> = {
  maxSpeedUpAttempts: 0,
  txTimeoutMs: 30_000, // 2-3 blocks at 12s/block
  cancelTxOnTimeout: false,
  priorityFeeRetryBumpPercentage: 0,
  stallTimeMs: 30_000, // Matches txTimeoutMs: the price must survive the whole window the tx is alive for.
  gasLimitBufferPercentage: 0,
};
