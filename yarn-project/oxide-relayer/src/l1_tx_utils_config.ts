import type { L1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';

import type { RunConfig } from './cli/config.js';

/** No fee-bump retries; a stuck tx is cancelled outright rather than resubmitted at a higher price. */
export const RELAYER_V1_L1_TX_UTILS_CONFIG: Partial<L1TxUtilsConfig> = {
  maxSpeedUpAttempts: 0,
  txTimeoutMs: 60_000, // 5 blocks at 12s/block
  cancelTxOnTimeout: true,
  priorityFeeRetryBumpPercentage: 0,
  stallTimeMs: 0,
};

/**
 * Flashbots Protect drops an unincluded tx after ~25 blocks (~6 minutes); wait out the whole drop window plus
 * margin before declaring NOT_MINED, so a timeout genuinely means "dropped, safe to re-evaluate".
 * Overridable with --submission-tx-timeout-ms.
 */
export const DEFAULT_SUBMISSION_TX_TIMEOUT_MS = 8 * 60_000;

/**
 * A cancellation must be allowed to price above the operator's fee cap -- with `maxGwei` at the cap exactly,
 * a sweep sent at the cap could never be cancelled. 2.5x covers the 150% bump L1TxUtils puts on cancellations.
 */
const CANCELLATION_FEE_HEADROOM = 2.5;

export function deriveRelayerL1TxUtilsConfig(config: RunConfig): Partial<L1TxUtilsConfig> {
  const out: Partial<L1TxUtilsConfig> = {
    ...RELAYER_V1_L1_TX_UTILS_CONFIG,
    gasLimitBufferPercentage: Math.max(0, Math.round((config.gasSafetyMultiplier - 1) * 100)),
  };
  if (config.submissionRpcUrl) {
    // Private submission profile. No cancellations: a cancel would broadcast publicly, burning the nonce in
    // the open and racing the (still privately pending) original. A timed-out tx is simply dropped by the
    // relay, so the existing NOT_MINED reconcile path re-evaluates the work item.
    out.cancelTxOnTimeout = false;
    out.txTimeoutMs = config.submissionTxTimeoutMs ?? DEFAULT_SUBMISSION_TX_TIMEOUT_MS;
    if (config.maxFeePerGas !== undefined) {
      // No cancellation fee headroom needed above the operator's cap.
      out.maxGwei = Number(config.maxFeePerGas) / 1e9;
    }
    return out;
  }
  if (config.maxFeePerGas !== undefined) {
    out.maxGwei = (Number(config.maxFeePerGas) / 1e9) * CANCELLATION_FEE_HEADROOM;
  }
  return out;
}
