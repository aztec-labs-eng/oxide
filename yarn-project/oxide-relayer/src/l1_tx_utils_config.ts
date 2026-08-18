import type { L1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';

/**
 * Submission is through a revert-protecting private relay, so a tx that stops being profitable is not included
 * and costs nothing.
 *
 * The chain-dependent half of the config is the expiry window, which `createRelayerSubmission` resolves from the
 * submission endpoint and layers on top of the values below. Callers take the config from there, not from here.
 *
 * No fee bumps. A speed-up resubmits the same calldata under a higher fee ceiling, which breaks the callers that price
 * an on-chain payout floor against the ceiling their tx carries.
 *
 * No cancellation. A cancellation is a plain self-transfer, so it cannot revert and revert protection cannot make it
 * free. `QueuedL1TxUtils` never sends one regardless of this flag; it is set here for documentation.
 *
 * Liveness. The send queue advances only when the in-flight tx is terminal, so `txTimeoutMs` must stay finite;
 * `0` (the base class's "disable timeout") would hold the queue until the tx mines. `createRelayerSubmission` is
 * the one place that sets it. TODO(benesjan): documented, not enforced.
 *
 * `stallTimeMs` cannot trigger a speed-up while `maxSpeedUpAttempts` is 0, but it is not dead config: `getGasPrice`
 * uses it to size the base-fee growth it builds into `maxFeePerGas`. `resolveProtectSubmission` keeps it equal to
 * the expiry window for that reason.
 */
export const RELAYER_V1_L1_TX_UTILS_CONFIG: Partial<L1TxUtilsConfig> = {
  maxSpeedUpAttempts: 0,
  cancelTxOnTimeout: false,
  priorityFeeRetryBumpPercentage: 0,
  gasLimitBufferPercentage: 0,
};
