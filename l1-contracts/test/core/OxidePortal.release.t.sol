// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";

/// @notice Coverage for the transient release budget: `release` may drain at most the tips accrued
///         by Pool-dispatched operations in the same transaction.
contract OxidePortalReleaseTest is OxidePortalBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT = address(0xA1);

  function test_GivenNoAccrual_WhenRelease_ThenReverts() external givenPortalIsInitialized {
    underlying.mint(address(portal), 100 ether);

    vm.expectRevert(Errors.OxidePortal__ReleaseExceedsAccruedTips.selector);
    vm.prank(address(pool));
    portal.release(1, PROCESSOR);
  }

  function test_GivenTippedWithdrawalProcessed_WhenReleaseWithinBudget_ThenPaysAndBudgetSpent()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-release-budget")
  {
    uint256 tip = 5 ether;
    underlying.mint(address(portal), 100 ether);

    vm.startPrank(address(pool));
    portal.processWithdrawal(_tippedWithdrawProcessData(tip));
    assertEq(portal.$releasableInTx(), tip);

    // Over-release is rejected while the budget is intact.
    vm.expectRevert(Errors.OxidePortal__ReleaseExceedsAccruedTips.selector);
    portal.release(tip + 1, PROCESSOR);

    portal.release(tip, PROCESSOR);
    assertEq(underlying.balanceOf(PROCESSOR), tip);
    assertEq(portal.$releasableInTx(), 0);

    // Budget exhausted: even 1 wei more is rejected.
    vm.expectRevert(Errors.OxidePortal__ReleaseExceedsAccruedTips.selector);
    portal.release(1, PROCESSOR);
    vm.stopPrank();
  }

  function test_GivenPoolBatchSettled_WhenExtraRelease_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-release-settled")
  {
    // A full Pool batch accrues and settles the tip in one go; afterwards the budget is spent and
    // a buggy extra drain is rejected.
    uint256 tip = 5 ether;
    underlying.mint(address(portal), 100 ether);

    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](1);
    batch[0] = Pool.ProcessWithdrawalRequest({
      processData: _tippedWithdrawProcessData(tip), subsidyContext: _rewardContext(tip)
    });

    vm.prank(PROCESSOR);
    pool.processWithdrawals(address(portal), subsidyManager, batch, 0);
    assertEq(underlying.balanceOf(PROCESSOR), tip);

    vm.expectRevert(Errors.OxidePortal__ReleaseExceedsAccruedTips.selector);
    vm.prank(address(pool));
    portal.release(1, PROCESSOR);
  }

  function _tippedWithdrawProcessData(uint256 _processorTip) internal view returns (bytes memory) {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.recipient = RECIPIENT;
    p.processorTip = _processorTip;

    IOxidePortal.WithdrawArgs memory args = IOxidePortal.WithdrawArgs({
      content: _content(p),
      epochNumber: p.epochNumber,
      leafIndex: p.leafIndex,
      path: _dummyPath(),
      checkpointNumber: p.checkpointNumber,
      withdrawalId: p.withdrawalId,
      teeSignature: _signTee(teePk, _finalDigest(p))
    });

    return abi.encodePacked(IOxidePortal.withdraw.selector, abi.encode(args));
  }

  function _rewardContext(uint256 _tip) internal pure returns (ITippedPortal.RewardContext memory) {
    WithdrawParams memory p = _defaultWithdrawParams();
    return ITippedPortal.RewardContext({
      operationSelector: IOxidePortal.withdraw.selector,
      epochNumber: p.epochNumber,
      checkpointNumber: p.checkpointNumber,
      messageLeafIndex: p.leafIndex,
      tip: _tip
    });
  }
}
