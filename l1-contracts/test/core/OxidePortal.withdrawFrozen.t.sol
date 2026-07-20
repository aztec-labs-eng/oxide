// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";

/// @notice `withdraw` scenarios that exercise the freeze gates: after freeze only pre-freeze archives are
///         trusted, and freeze-epoch consumption is capped to the freeze checkpoint count.
contract OxidePortalWithdrawFrozenTest is OxidePortalBase {
  /// @dev Freeze at epoch 4 / checkpoint 11 with `_count` proven freeze-epoch outbox slots.
  function _freezeFreezeEpoch(uint256 _count) internal {
    _setCheckpoint(4);
    if (_count > 0) {
      outbox.setRoot(4, _count, bytes32(uint256(0xC0FFEE)));
    }
    _freezeAsOwner();
  }

  function test_GivenFreezeEpochWithdrawal_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen")
  {
    // it should consume the outbox at a depth capped by the freeze checkpoint count
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    _freezeFreezeEpoch(2);

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _withdrawFrozen(p, 2, 0, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));

    assertEq(outbox.callCount(), 1);
    (,,,,, uint256 epoch, uint256 numCheckpointsInEpoch, uint256 calledLeafIndex, uint256 pathLength) = outbox.calls(0);
    assertEq(epoch, p.epochNumber);
    assertEq(numCheckpointsInEpoch, portal.$freezeCheckpointCount());
    assertEq(numCheckpointsInEpoch, 2);
    assertEq(calledLeafIndex, 0);
    assertEq(pathLength, 0);
  }

  function test_GivenConsumeDepthPastFreezeCount_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-deep")
  {
    // it should revert before consuming: a depth past the freeze count could reach post-freeze messages
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    _freezeFreezeEpoch(2);

    bytes32[] memory path = new bytes32[](0);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__ProofDepthPastFreeze.selector);
    _withdrawFrozen(p, 3, 0, path, sig);
  }

  function test_GivenEpochAfterFreezeEpoch_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-epoch")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 5;
    _freezeFreezeEpoch(1);

    bytes32[] memory path = new bytes32[](0);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__EpochPastFreeze.selector);
    _withdrawFrozen(p, 1, 0, path, sig);
  }

  function test_GivenCheckpointAfterFreeze_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-checkpoint")
  {
    // it should revert even for a pre-freeze epoch: the checkpoint gate is independent of the epoch gate
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 3;
    p.checkpointNumber = DEFAULT_CHECKPOINT_NUMBER + 1;
    _freezeFreezeEpoch(1);

    bytes32[] memory path = new bytes32[](0);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__CheckpointPastFreeze.selector);
    _withdrawFrozen(p, 1, 0, path, sig);
  }

  function test_GivenEpochBeforeFreezeEpoch_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-previous-epoch")
  {
    // it should honour the caller-supplied consume depth: pre-freeze epochs commit only to pre-freeze checkpoints
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 3;
    _freezeFreezeEpoch(1);

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _withdrawFrozen(p, 7, p.leafIndex, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertEq(outbox.callCount(), 1);
    (,,,,, uint256 epoch, uint256 numCheckpointsInEpoch,,) = outbox.calls(0);
    assertEq(epoch, p.epochNumber);
    assertEq(numCheckpointsInEpoch, 7);
  }

  function test_GivenAmountExceedsTxLimit_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-over-cap")
  {
    // it should revert before consuming the outbox so a freeze-epoch withdrawal cannot exceed the per-tx cap
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    p.amount = OxideConstants.TX_AMOUNT_CAP + 1;
    _freezeFreezeEpoch(2);

    bytes32[] memory path = new bytes32[](0);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.Caps__TxLimitSurpassed.selector);
    _withdrawFrozen(p, 2, 0, path, sig);
  }

  function test_GivenPortalWasFrozenAfterRollupReplacement_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-replaced-rollup")
    givenRollupIsNonCanonical
  {
    // it should allow freeze-epoch withdrawals through the frozen outbox path
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    _setCheckpoint(4);
    outbox.setRoot(4, 1, bytes32(uint256(0xC0FFEE)));

    vm.prank(USER);
    portal.freeze();

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _withdrawFrozen(p, 1, 0, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));
    assertEq(outbox.callCount(), 1);
  }

  function test_GivenMessageOnlyUnderPostFreezeRoot_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-root")
  {
    // it should bubble the outbox revert: consuming at the freeze checkpoint count rejects a message that
    // only lands in a post-freeze root slot
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    _freezeFreezeEpoch(1);

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    bytes memory outboxErr = abi.encodeWithSignature("Outbox__NothingToConsumeAtEpoch(uint256)", p.epochNumber);
    outbox.primeRevert(outboxErr);

    vm.expectRevert(outboxErr);
    _withdrawFrozen(p, 1, 0, path, sig);
  }

  function test_GivenFreezeEpochWithdrawalAlreadyClaimed_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-replay")
  {
    // it should revert on replay
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    _freezeFreezeEpoch(2);

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _withdrawFrozen(p, 2, 0, path, sig);

    vm.expectRevert(CoreErrors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    _withdrawFrozen(p, 2, 0, path, sig);
  }

  function test_GivenPoolDispatchesFreezeEpochWithdraw_WhenProcessWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-pool-dispatch")
  {
    // it should run the withdraw path and return the reward context for the freeze epoch
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    p.processorTip = 1 ether;
    p.proverTip = 2 ether;
    uint256 expectedRecipientAmount = p.amount - p.processorTip - p.proverTip;
    _freezeFreezeEpoch(2);

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    bytes memory processData = abi.encodePacked(
      IOxidePortal.withdraw.selector,
      abi.encode(
        IOxidePortal.WithdrawArgs({
          content: _content(p),
          epochNumber: p.epochNumber,
          numCheckpointsInEpoch: 2,
          leafIndex: uint256(0),
          path: path,
          checkpointNumber: p.checkpointNumber,
          withdrawalId: p.withdrawalId,
          teeSignature: sig
        })
      )
    );

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, expectedRecipientAmount);

    vm.prank(address(pool));
    ITippedPortal.RewardContext memory ctx = portal.processWithdrawal(processData);

    assertEq(ctx.operationSelector, IOxidePortal.withdraw.selector);
    assertEq(ctx.epochNumber, p.epochNumber);
    assertEq(ctx.messageLeafIndex, 0);
    assertEq(ctx.tip, p.processorTip);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + expectedRecipientAmount);
    assertEq(underlying.balanceOf(address(portal)), p.processorTip + p.proverTip);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));
  }
}
