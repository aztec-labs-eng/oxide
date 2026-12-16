// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

library PolymarketBetErrors {
  error PolymarketBetExecutor__InvalidPortal();
  error PolymarketBetExecutor__InvalidRootChain();
  error PolymarketBetExecutor__ZeroConditionalTokens();
  error PolymarketBetExecutor__UnauthorizedCaller();
  error PolymarketBetExecutor__UnsupportedFlow();
  error PolymarketBetExecutor__InvalidUserPayload();
  error PolymarketBetExecutor__InvalidRelayerPayload();
  error PolymarketBetExecutor__ZeroPayoutCommitment();
  error PolymarketBetExecutor__RelayerTipExceedsAmount();
  error PolymarketBetExecutor__ZeroTipRecipient();
  error PolymarketBetExecutor__BetNotOpen();
  error PolymarketBetExecutor__SettlementWindowClosed();
  error PolymarketBetExecutor__NotAConditionResolution();
  error PolymarketBetExecutor__OutcomeCountMismatch();
  error PolymarketBetExecutor__NotClaimable();
  error PolymarketBetExecutor__AlreadyClaimed(uint256 stakeIndex);
  error PolymarketBetExecutor__NothingToClaim(uint256 stakeIndex);

  error PolygonCheckpointProof__UnknownCheckpoint();
  error PolygonCheckpointProof__BlockNotInCheckpoint();
  error PolygonCheckpointProof__InvalidBlockProof();
  error PolygonCheckpointProof__InvalidReceipt();
  error PolygonCheckpointProof__LogIndexOutOfRange();
}
