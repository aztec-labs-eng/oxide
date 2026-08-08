import type { L1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';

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
  // The only absolute ceiling on a price the relayer signs at, and a sanity backstop rather than a profitability
  // knob: every rail refuses to submit at a loss on its own, on-chain through the executor floor or off-chain
  // through the sweep profit check. Keep it far above any realistic price, because L1TxUtils clamps cancellations
  // with it too -- a transaction sent at this ceiling could never be cancelled by the 150% bump.
  maxGwei: 2000,
};
