// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";

contract OxidePortalConsumeProverClaimContextTest is OxidePortalBase {
  function _claimData(WithdrawParams memory _p, bytes memory _sig) internal pure returns (bytes memory) {
    return abi.encodePacked(
      IOxidePortal.withdraw.selector,
      abi.encode(
        IOxidePortal.ProverClaimArgs({
          content: _content(_p),
          checkpointNumber: _p.checkpointNumber,
          withdrawalId: _p.withdrawalId,
          teeSignature: _sig
        })
      )
    );
  }

  /// @dev Call the Pool-only prover claim entrypoint.
  function _callAsPool(bytes memory _data, uint256 _epochNumber, uint256 _proofLength)
    internal
    returns (bytes32 messageContent, uint256 tip)
  {
    vm.prank(address(pool));
    return portal.consumeProverClaimContext(_data, _epochNumber, _proofLength);
  }

  /// @dev Freeze with the proven checkpoint mapped to `_epoch` and a single outbox root at depth
  ///      `_checkpointCount`, so `$freezeEpochNumber == _epoch` and `$freezeCheckpointCount == _checkpointCount`.
  function _freezeAtEpoch(uint256 _epoch, uint256 _checkpointCount) internal {
    _setCheckpoint(_epoch);
    outbox.setRoot(_epoch, _checkpointCount, bytes32(uint256(0xF11B)));
    vm.prank(OWNER);
    portal.freeze();
  }

  // ── unfrozen ──

  function test_GivenValidClaim_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-happy")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 4 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    (bytes32 messageContent, uint256 tip) = _callAsPool(_claimData(p, sig), p.epochNumber, 1);

    assertEq(messageContent, _contentHash(p));
    assertEq(tip, p.proverTip);
  }

  function test_GivenUnknownCheckpoint_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-unknown-checkpoint")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 1 ether;
    p.checkpointNumber = p.checkpointNumber + 100;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__UnknownCheckpoint.selector);
    _callAsPool(_claimData(p, sig), p.epochNumber, 1);
  }

  function test_GivenUnprovenCheckpoint_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-unproven-checkpoint")
  {
    // Anchor sits on the pending chain (archiveAt != 0) but above the proven tip, so it could still be pruned.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 1 ether;
    p.checkpointNumber = rollup.getProvenCheckpointNumber() + 1;
    rollup.setArchive(p.checkpointNumber, p.archiveRoot);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__UnprovenCheckpoint.selector);
    _callAsPool(_claimData(p, sig), p.epochNumber, 1);
  }

  function test_GivenUnregisteredTee_WhenConsumeProverClaimContext_ThenReverts() external givenPortalIsInitialized {
    WithdrawParams memory p = _defaultWithdrawParams();
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-unreg");
    bytes memory sig = _signTee(unregisteredPk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__UnregisteredTEE.selector);
    _callAsPool(_claimData(p, sig), p.epochNumber, 1);
  }

  // ── frozen ──

  function test_GivenFrozenAndEpochBeforeFreeze_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-pre-freeze")
    givenPortalIsFrozen
  {
    // Earlier epochs were sealed before freeze, so the withdraw path validates against the
    // per-checkpoint archive without a membership check.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber() - 1;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    (, uint256 tip) = _callAsPool(_claimData(p, sig), p.epochNumber, 1);
    assertEq(tip, p.proverTip);
  }

  function test_GivenFrozenAndFreezeEpochProofWithinFreezeDepth_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-freeze-epoch-ok")
  {
    // Freeze epoch with checkpoint count 3; a claim whose proof length is at most that count is
    // constrained to a root written before the freeze, so it is accepted.
    WithdrawParams memory p = _defaultWithdrawParams();
    _freezeAtEpoch(p.epochNumber, 3);

    bytes memory sig = _signTee(teePk, _finalDigest(p));

    (, uint256 tip) = _callAsPool(_claimData(p, sig), p.epochNumber, 3);
    assertEq(tip, p.proverTip);
  }

  function test_GivenFrozenAndFreezeEpochProofDepthPastFreeze_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-freeze-epoch-deep")
  {
    // A proof length past the freeze checkpoint count would let the claim rely on a post-freeze root.
    WithdrawParams memory p = _defaultWithdrawParams();
    _freezeAtEpoch(p.epochNumber, 3);

    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__ProofDepthPastFreeze.selector);
    _callAsPool(_claimData(p, sig), p.epochNumber, 4);
  }

  function test_GivenFrozenAndEpochAfterFreeze_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-after-freeze")
    givenPortalIsFrozen
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber() + 1;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__EpochPastFreeze.selector);
    _callAsPool(_claimData(p, sig), p.epochNumber, 1);
  }

  function test_GivenFrozenAndCheckpointAfterFreeze_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-checkpoint-past-freeze")
    givenPortalIsFrozen
  {
    // Independent of the epoch gate: a checkpoint past the freeze boundary is rejected even for a
    // pre-freeze epoch.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber() - 1;
    p.checkpointNumber = portal.$freezeCheckpointNumber() + 1;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__CheckpointPastFreeze.selector);
    _callAsPool(_claimData(p, sig), p.epochNumber, 1);
  }

  // ── dispatch ──

  function test_GivenUnknownSelector_WhenConsumeProverClaimContext_ThenReverts() external givenPortalIsInitialized {
    bytes4 fake = bytes4(0xDEADBEEF);
    bytes memory data = abi.encodePacked(fake);
    vm.expectRevert(abi.encodeWithSelector(CoreErrors.OxidePortal__UnsupportedOperation.selector, fake));
    _callAsPool(data, _defaultWithdrawParams().epochNumber, 0);
  }

  function test_GivenNonPoolCaller_WhenConsumeProverClaimContext_ThenReverts() external givenPortalIsInitialized {
    // Anyone (e.g. someone holding a leaked TEE signature) calling directly is rejected, so the
    // only path that can mark a withdrawalId as prover-claim-spent is a Pool prover-claim call
    // that actually pays out.
    bytes memory data = abi.encodePacked(IOxidePortal.withdraw.selector);
    vm.expectRevert(CoreErrors.OxidePortal__NotPool.selector);
    portal.consumeProverClaimContext(data, _defaultWithdrawParams().epochNumber, 0);
  }

  function test_GivenSameWithdrawalIdReused_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-replay")
  {
    // One TEE signature can satisfy `consumeProverClaimContext` against multiple outbox leaves
    // with the same content (e.g. duplicate leaves injected by a compromised L2). The
    // `withdrawalId` replay key shuts that down on the second attempt.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 1 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _callAsPool(_claimData(p, sig), p.epochNumber, 1);

    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.OxidePortal__WithdrawalProverClaimAlreadyMade.selector, p.withdrawalId)
    );
    _callAsPool(_claimData(p, sig), p.epochNumber, 1);
  }

  function test_GivenSameWithdrawalIdDifferentLeaf_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-replay-different-leaf")
  {
    // The TEE digest binds `(archive, withdrawalId, messageHash)` — leafIndex is not in the
    // signed payload. A compromised L2 could land the same content at two outbox positions; this
    // test pins that the same `(withdrawalId, sig)` cannot be replayed against a different leaf.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.leafIndex = 10;
    p.proverTip = 1 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _callAsPool(_claimData(p, sig), p.epochNumber, 1);

    p.leafIndex = 11;
    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.OxidePortal__WithdrawalProverClaimAlreadyMade.selector, p.withdrawalId)
    );
    _callAsPool(_claimData(p, sig), p.epochNumber, 1);
  }

  function test_L2PortalReturnsInitializedAddress() external givenPortalIsInitialized {
    assertEq(portal.L2_PORTAL(), L2_PORTAL);
  }
}

contract OxidePortalConsumeProverClaimContextFpcCutTest is OxidePortalConsumeProverClaimContextTest {
  uint256 internal constant CUT = 25e16;

  function setUp() public override {
    fpcFundingCut = CUT;
    super.setUp();
  }

  function test_GivenFpcCut_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-claim-cut")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 4 ether;
    p.processorTip = 1 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    (, uint256 tip) = _callAsPool(_claimData(p, sig), p.epochNumber, 1);

    assertEq(tip, p.proverTip);
  }
}
