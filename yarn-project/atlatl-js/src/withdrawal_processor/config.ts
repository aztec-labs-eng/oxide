import { L1_TRANSACTION_GAS_CAP } from '../types.js';

export const TRANSACTION_POLICY__MAX_BATCH_GAS = L1_TRANSACTION_GAS_CAP;

export const BATCHING_POLICY__MIN_WITHDRAWAL_TIP = 0n;
export const BATCHING_POLICY__ALLOW_UNPROFITABLE = false;

export const JOB_MANAGER__POLLING_INTERVAL_MS = 5_000;
// How long a declined batch is held out of re-screening before the next selection attempt.
export const JOB_MANAGER__DEFERRAL_BACKOFF_MS = 30_000;

// Times a job may be re-queued after a failed build or submission before it is dropped.
export const JOB__MAX_RETRIES = 50;

export const TX_SOURCE__POLLING_INTERVAL_MS = 1_000;
