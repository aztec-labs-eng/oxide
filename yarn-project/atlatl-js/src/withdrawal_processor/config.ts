export const WITHDRAWAL_POLICY__MIN_TIP = 0n;
export const WITHDRAWAL_POLICY__MIN_PROFIT = 0n;
export const WITHDRAWAL_POLICY__MIN_PROFIT_MARGIN_BPS = 0n;

export const JOB_SUBMITTER__POLLING_INTERVAL_MS = 5_000;
export const JOB_SUBMITTER__DEFERRAL_BACKOFF_MS = 30_000;

// Times a job may be re-queued after a failed build or submission before it is dropped.
export const JOB__MAX_RETRIES = 50;

export const TX_SOURCE__POLLING_INTERVAL_MS = 1_000;
