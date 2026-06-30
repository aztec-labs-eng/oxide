// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {TEEPortal} from "@core/TEEPortal.sol";
import {Caps} from "@core/Caps.sol";
import {Decoder} from "@core/lib/Decoder.sol";
import {ITEEPortal} from "@core/interfaces/ITEEPortal.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {TEEPortalBase} from "@test/core/TEEPortalBase.t.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";

contract TEEPortalRefundWithdrawalTest is TEEPortalBase {
  function test_GivenPortalIsNotFrozen_WhenRefundWithdrawalIsCalled() external givenPortalIsInitialized {
    // it should revert
    bytes32[] memory path = new bytes32[](0);

    vm.expectRevert(CoreErrors.TEEPortal__NotFrozen.selector);
    portal.refundWithdrawal(
      ITEEPortal.RefundWithdrawalArgs({
        content: ITEEPortal.WithdrawContent({
          recipient: USER, amount: 1 ether, processorTip: 0, proverTip: 0, randomness: 0
        }),
        epochNumber: 0,
        leafIndex: 0,
        frozenPath: path,
        currentPath: path,
        withdrawalId: bytes32(0),
        teeSignature: ""
      })
    );
  }

  function test_GivenMessageIsInFreezeEpoch_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen")
  {
    // it should prove against the frozen out hash
    // it should consume through the outbox
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    bytes32 messageHash = _messageHash(p);
    _setCheckpoint(p.epochNumber, messageHash);
    _freezeAsOwner();

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _refundWithdrawal(p, 0, path, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));

    assertEq(outbox.callCount(), 1);
    (,,,,, uint256 epoch, uint256 calledLeafIndex, uint256 pathLength) = outbox.calls(0);
    assertEq(epoch, p.epochNumber);
    assertEq(calledLeafIndex, 0);
    assertEq(pathLength, 0);
  }

  function test_GivenAmountExceedsTxLimit_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-over-cap")
  {
    // it should revert before consuming the outbox so a refund cannot exceed the per-tx cap
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    p.amount = OxideConstants.TX_AMOUNT_CAP + 1;
    bytes32 messageHash = _messageHash(p);
    _setCheckpoint(p.epochNumber, messageHash);
    _freezeAsOwner();

    bytes32[] memory path = new bytes32[](0);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.Caps__TxLimitSurpassed.selector);
    _refundWithdrawal(p, 0, path, path, sig);
  }

  function test_GivenPortalWasFrozenAfterRollupReplacement_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-replaced-rollup")
    givenRollupIsNonCanonical
  {
    // it should allow already-initiated withdrawals through the frozen outbox path
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    bytes32 messageHash = _messageHash(p);
    _setCheckpoint(p.epochNumber, messageHash);

    vm.prank(USER);
    portal.freeze();

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _refundWithdrawal(p, 0, path, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));
    assertEq(outbox.callCount(), 1);
  }

  function test_GivenMessageIsBeforeFreezeEpoch_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-previous-epoch")
  {
    // it should rely on the existing outbox root
    // it should not require a frozen path proof
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 3;
    _setCheckpoint(4, bytes32(uint256(0xF3EE5E)));
    _freezeAsOwner();

    bytes32[] memory frozenPath = new bytes32[](0);
    bytes32[] memory currentPath = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _refundWithdrawal(p, p.leafIndex, frozenPath, currentPath, sig);

    assertEq(outbox.callCount(), 1);
    (,,,,, uint256 epoch, uint256 calledLeafIndex, uint256 pathLength) = outbox.calls(0);
    assertEq(epoch, p.epochNumber);
    assertEq(calledLeafIndex, p.leafIndex);
    assertEq(pathLength, currentPath.length);
  }

  function test_GivenMessageIsNotInFrozenOutHash_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-root")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    bytes32 frozenOutHash = bytes32(uint256(0xBADC0DE));
    _setCheckpoint(p.epochNumber, frozenOutHash);
    _freezeAsOwner();

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    bytes32 messageHash = _messageHash(p);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.MerkleLib__InvalidRoot.selector, frozenOutHash, messageHash, messageHash, 0)
    );
    _refundWithdrawal(p, 0, path, path, sig);
  }

  function test_GivenFreezeEpochPathsHaveDifferentLengths_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-path")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    bytes32 messageHash = _messageHash(p);
    _setCheckpoint(p.epochNumber, messageHash);
    _freezeAsOwner();

    bytes32[] memory frozenPath = new bytes32[](0);
    bytes32[] memory currentPath = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.TEEPortal__FrozenPathLengthMismatch.selector);
    _refundWithdrawal(p, 0, frozenPath, currentPath, sig);
  }

  function test_GivenEpochIsAfterFreezeEpoch_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-epoch")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 5;
    bytes32[] memory path = new bytes32[](0);
    _freezeAsOwner();

    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.TEEPortal__EpochAfterFreeze.selector);
    _refundWithdrawal(p, 0, path, path, sig);
  }

  function test_GivenFrozenWithdrawalDigestIsAlreadySpent_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-replay")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    bytes32 messageHash = _messageHash(p);
    _setCheckpoint(p.epochNumber, messageHash);
    _freezeAsOwner();

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _refundWithdrawal(p, 0, path, path, sig);

    vm.expectRevert(CoreErrors.TEEPortal__WithdrawalAlreadyClaimed.selector);
    _refundWithdrawal(p, 0, path, path, sig);
  }

  function test_GivenDirectCallerSubmitsProcessorTip_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-direct-processor-tip")
  {
    // it should reject the direct call so processor-tipped frozen-withdraw refunds go through the Pool
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    p.processorTip = 1 ether;
    bytes32 messageHash = _messageHash(p);
    _setCheckpoint(p.epochNumber, messageHash);
    _freezeAsOwner();

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.TEEPortal__DirectCallTipped.selector);
    _refundWithdrawal(p, 0, path, path, sig);
  }

  function test_GivenDirectCallerSubmitsProverTip_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-direct-prover-tip")
  {
    // it should accept the direct call and leave the prover tip in escrow for eligible provers
    // to claim through the Pool
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    p.proverTip = 2 ether;
    uint256 expectedRecipientAmount = p.amount - p.proverTip;
    bytes32 messageHash = _messageHash(p);
    _setCheckpoint(p.epochNumber, messageHash);
    _freezeAsOwner();

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, expectedRecipientAmount);

    _refundWithdrawal(p, 0, path, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + expectedRecipientAmount);
    assertEq(underlying.balanceOf(address(portal)), p.proverTip);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));
  }

  function test_GivenPoolCallsRefundDirectly_WhenRefundWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-pool-direct-bypass")
  {
    // it should reject the call so the Pool can only finalize refunds via `processWithdrawal`
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    bytes32 messageHash = _messageHash(p);
    _setCheckpoint(p.epochNumber, messageHash);
    _freezeAsOwner();

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.TEEPortal__PoolMustUseDispatch.selector);
    vm.prank(address(pool));
    _refundWithdrawal(p, 0, path, path, sig);
  }

  function test_GivenPoolDispatchesRefundWithdrawal_WhenProcessWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-pool-dispatch")
  {
    // it should run the refund path and return the context pinned to the freeze checkpoint
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 4;
    p.processorTip = 1 ether;
    p.proverTip = 2 ether;
    uint256 expectedRecipientAmount = p.amount - p.processorTip - p.proverTip;
    bytes32 messageHash = _messageHash(p);
    _setCheckpoint(p.epochNumber, messageHash);
    _freezeAsOwner();
    uint256 freezeCheckpointNumber = portal.$freezeCheckpointNumber();

    bytes32[] memory path = new bytes32[](0);
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    bytes memory processData = abi.encodePacked(
      ITEEPortal.refundWithdrawal.selector,
      abi.encode(
        ITEEPortal.RefundWithdrawalArgs({
          content: _content(p),
          epochNumber: p.epochNumber,
          leafIndex: uint256(0),
          frozenPath: path,
          currentPath: path,
          withdrawalId: p.withdrawalId,
          teeSignature: sig
        })
      )
    );

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, expectedRecipientAmount);

    vm.prank(address(pool));
    ITippedPortal.RewardContext memory ctx = portal.processWithdrawal(processData);

    assertEq(ctx.operationSelector, ITEEPortal.refundWithdrawal.selector);
    assertEq(ctx.epochNumber, p.epochNumber);
    assertEq(ctx.checkpointNumber, freezeCheckpointNumber);
    assertEq(ctx.messageLeafIndex, 0);
    assertEq(ctx.tip, p.processorTip);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + expectedRecipientAmount);
    assertEq(underlying.balanceOf(address(portal)), p.processorTip + p.proverTip);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));
  }
}
