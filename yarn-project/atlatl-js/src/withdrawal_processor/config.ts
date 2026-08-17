import { L1_TRANSACTION_GAS_CAP } from '../types.js';

export const TRANSACTION_POLICY__MAX_BATCH_GAS = L1_TRANSACTION_GAS_CAP;

// Worst-case gas the OperationExecutor wrapper adds on top of the bare `Pool.processWithdrawals` call.
// TODO(benesjan): One ERC20 transfer can be optimized away from the executor.
export const EXECUTOR_MAX_OVERHEAD_GAS = 65_000n;

export const BATCHING_POLICY__MIN_WITHDRAWAL_TIP = 0n;
export const BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT = 0n;
export const BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT_MARGIN_BPS = 0n;
export const BATCHING_POLICY__MIN_BATCH_PROFIT = 0n;
export const BATCHING_POLICY__MIN_BATCH_PROFIT_MARGIN_BPS = 0n;

export const PROFIT_MANAGER__POLLING_INTERVAL_MS = 5_000;
// How long a Portal whose proven set did not change is left alone after a declined evaluation. Long enough that
// gas and feed quotes have genuinely moved before the set is priced again.
export const PROFIT_MANAGER__DEFERRAL_BACKOFF_MS = 30_000;

// Times a job may be re-queued after a failed build or submission before it is dropped.
export const JOB__MAX_RETRIES = 50;

export const TX_SOURCE__POLLING_INTERVAL_MS = 1_000;
