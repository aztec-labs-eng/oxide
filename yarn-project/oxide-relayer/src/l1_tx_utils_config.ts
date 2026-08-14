import type { L1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';

/**
 * Submission is through a revert-protecting private relay, so a tx that stops being profitable is not included
 * and costs nothing.
 *
 * On mainnet `txTimeoutMs`/`stallTimeMs` are derived from the relay's own drop window and override the values
 * below (see `resolveRevertProtectedRpc`). Below are the dev/test defaults, where txs mine immediately and the
 * window is arbitrary.
 *
 * No fee bumps. A speed-up resubmits the same calldata under a higher fee ceiling, which breaks the callers that price
 * an on-chain payout floor against the ceiling their tx carries.
 *
 * No cancellation. A cancellation is a plain self-transfer, so it cannot revert and revert protection cannot make it
 * free. `QueuedL1TxUtils` never sends one regardless of this flag; it is set here for documentation.
 *
 * Liveness. The send queue advances only when the in-flight tx is terminal, so `txTimeoutMs` must stay finite;
 * `0` (the base class's "disable timeout") would hold the queue until the tx mines. TODO(benesjan): documented,
 * not enforced.
 *
 * `stallTimeMs` cannot trigger a speed-up while `maxSpeedUpAttempts` is 0, but it is not dead config: `getGasPrice`
 * uses it to size the base-fee growth it builds into `maxFeePerGas`. `resolveRevertProtectedRpc` keeps it equal to
 * the expiry window for that reason.
 */
export const RELAYER_V1_L1_TX_UTILS_CONFIG: Partial<L1TxUtilsConfig> = {
  maxSpeedUpAttempts: 0,
  txTimeoutMs: 30_000, // Dev/test default; on mainnet the value derived from the relay's drop window replaces it.
  cancelTxOnTimeout: false,
  priorityFeeRetryBumpPercentage: 0,
  stallTimeMs: 30_000, // Matches txTimeoutMs, like the mainnet values derived by resolveRevertProtectedRpc.
  gasLimitBufferPercentage: 0,
};
