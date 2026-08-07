import { L1_TRANSACTION_GAS_CAP } from '../types.js';

export {
  PRICE_ORACLE__GAS_COST_TTL_MS,
  PRICE_ORACLE__NATIVE_TOKEN_PRICE_TTL_MS,
  PRICE_ORACLE__TOKEN_PRICE_TTL_MS,
} from '../price_oracle/config.js';

export const TRANSACTION_POLICY__MAX_BATCH_GAS = L1_TRANSACTION_GAS_CAP;

// Worst-case gas the OperationExecutor wrapper adds on top of the bare `Pool.processWithdrawals` call.
export const EXECUTOR_MAX_OVERHEAD_GAS = 65_000n;

export const BATCHING_POLICY__MIN_WITHDRAWAL_TIP = 0n;
export const BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT = 0n;
export const BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT_MARGIN_BPS = 0n;
export const BATCHING_POLICY__MIN_BATCH_PROFIT = 0n;
export const BATCHING_POLICY__MIN_BATCH_PROFIT_MARGIN_BPS = 0n;

// Batch withdrawals even when the reward does not cover gas. One flag for the whole relayer, not per portal.
export const ALLOW_UNPROFITABLE = false;

export const PROFIT_MANAGER__POLLING_INTERVAL_MS = 5_000;
// How long an unprofitable batch is held out of re-pricing. Set above the price-oracle TTLs so the next
// attempt re-prices against genuinely refreshed gas/token quotes.
export const PROFIT_MANAGER__DEFERRAL_BACKOFF_MS = 30_000;

// Times a job may be re-queued after a failed build or submission before it is dropped.
export const JOB__MAX_RETRIES = 50;

export const TX_SOURCE__POLLING_INTERVAL_MS = 1_000;
