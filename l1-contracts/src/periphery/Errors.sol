// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @title Errors
 * @notice Custom errors for the periphery contracts, prefixed by the contract that raises them.
 * @dev `Registry.OffchainLookup` is intentionally absent: it is the EIP-3668 standard error and must keep its
 *      exact name and selector, so it stays declared inline in `Registry`.
 */
library Errors {
  // ── OxideAccount ──
  error OxideAccount__InvalidR1Key();
  error OxideAccount__AuthKeyIndexOutOfBounds();
  error OxideAccount__CannotRemoveLastKey();
  error OxideAccount__AuthKeyMismatch();
  error OxideAccount__NotClone();

  // ── OxideAccountFactory ──
  error OxideAccountFactory__InvalidBootstrapOwner();

  // ── Pool ──
  error Pool__InvalidToken();
  error Pool__InvalidProver();
  error Pool__PortalAlreadyRegisteredForToken();
  error Pool__WrongRewardPool();
  error Pool__PortalNotRegistered();
  error Pool__NoPortalForToken(address token);
  error Pool__DepositBelowFee(uint256 amount, uint256 fee);
  error Pool__MissingSubsidyManager();
  error Pool__MissingDepositFeeStore();
  error Pool__ProcessorRewardBelowFloor();
  error Pool__BatchProcessorRewardBelowFloor();
  error Pool__ContextMismatch();
  error Pool__ProverRewardBelowFloor();
  error Pool__BatchProverRewardBelowFloor();
  error Pool__NotSelf();
  error Pool__CheckpointAlreadyProven(uint256 checkpointNumber, uint256 provenCheckpointNumber);
  error Pool__FirstProverNotPrepared(uint256 checkpointNumber, address prover);
  error Pool__CheckpointNotJustProven(uint256 checkpointNumber, uint256 provenCheckpointNumber);
  error Pool__FirstProverAlreadyRecorded(uint256 checkpointNumber, address existingFirstProver);
  error Pool__InvalidProofLengthForCheckpoint(uint256 checkpointNumber, uint256 proofLength);
  error Pool__ProverDidNotSubmit(address prover, uint256 epochNumber, uint256 proofLength);
  error Pool__TruncateLengthTooLarge();

  // ── ProverClaimLib ──
  error ProverClaim__UnprovenEpoch(uint256 epochNumber);
  error ProverClaim__PathTooShort(uint256 pathLength, uint256 minimumPathLength);
  error ProverClaim__PathTooLong(uint256 pathLength);
  error ProverClaim__LeafIndexOutOfBounds(uint256 leafIndex, uint256 pathLength);
  error ProverClaim__CheckpointEpochMismatch(uint256 checkpointNumber, uint256 epochNumber);
  error ProverClaim__CheckpointNotEpochBoundary(uint256 checkpointNumber, uint256 epochNumber);
  error ProverClaim__ProofLengthBelowMessageCheckpoint(uint256 proofLength, uint256 messageCheckpointPosition);
  error ProverClaim__ProofCheckpointNotInEpoch(uint256 proofCheckpointNumber, uint256 epochNumber);
  error ProverClaim__ProverDidNotSubmit(address prover, uint256 epochNumber, uint256 proofLength);
  error ProverClaim__ClaimAlreadyTracked(address portal, uint256 epochNumber, uint256 leafId);
  error ProverClaim__NotFirstProver(uint256 checkpointNumber, address firstProver);
  error ProverClaim__LongerCaptureExists(uint256 checkpointNumber, address registered);

  // ── Registry ──
  error Registry__UnsupportedResolverFunction(bytes4 selector);
  error Registry__MalformedResolveData();
  error Registry__RollupVersionMismatch(uint256 resolverVersion, uint256 userVersion);
  error Registry__InvalidProof();
  error Registry__StaleProof(uint32 proofDay, uint32 currentDay);
  error Registry__UserRecordMismatch();
  error Registry__ResolverRecordMismatch();
  error Registry__EmptyNameHash();
  error Registry__UserAlreadyExists();
  error Registry__NameHashAlreadyRegistered();
  error Registry__EmptyResolverURL();
  error Registry__EmptyDepositPool();
  error Registry__EmptyDepositFeeStore();
  error Registry__EmptyResolverL2Address();
  error Registry__ResolverAlreadyExists(address resolver);
  error Registry__ResolverNotFound(address resolver);
  error Registry__UserNotFound();
  error Registry__DomainAuthExpired();
  error Registry__DomainNonceAlreadyUsed();
  error Registry__InvalidDomainSignature();
  error Registry__NotDomainOwner();

  // ── SIPA ──
  error SIPA__EmptyBalance();
  error SIPA__RollupVersionMismatch();
  error SIPA__NonceAlreadyUsed();
  error SIPA__InvalidSignature();
  error SIPA__EthTransferFailed();
  error SIPA__NotClone();

  // ── SubsidyManager ──
  error SubsidyManager__UnauthorizedPool();
  error SubsidyManager__WrongPortal();
  error SubsidyManager__WrongToken();
  error SubsidyManager__FeedWithoutCode();

  // ── OxideExitFixedProfitSubsidyManager ──
  error OxideExitFixedProfitSubsidyManager__UnauthorizedPool();
  error OxideExitFixedProfitSubsidyManager__WrongPortal();
  error OxideExitFixedProfitSubsidyManager__WrongToken();
  error OxideExitFixedProfitSubsidyManager__FeedWithoutCode();
  error OxideExitFixedProfitSubsidyManager__ProverAllowingSkipUnsupported();
}
