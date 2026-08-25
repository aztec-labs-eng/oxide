// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {Errors as PeripheryErrors} from "@periphery/Errors.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

contract PlainWithdrawalExecutorTest is OxidePortalBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT_A = address(0xA1);
  address internal constant RECIPIENT_B = address(0xB2);

  PlainWithdrawalExecutor internal executor;

  function setUp() public override {
    super.setUp();
    executor = new PlainWithdrawalExecutor();
  }

  function test_GivenValidWithdrawal_WhenExecute_ThenTipIsPaid()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-ok")
  {
    bytes memory processData = _buildWithdrawal(RECIPIENT_A, 200 ether, 10 ether, 3 ether, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 200 ether);

    vm.prank(PROCESSOR);
    uint256 payout = executor.execute(ITippedPortal(address(portal)), processData, 0);

    assertEq(payout, 10 ether);
    assertEq(underlying.balanceOf(PROCESSOR), payout);
    assertEq(underlying.balanceOf(RECIPIENT_A), 187 ether);
    assertEq(underlying.balanceOf(address(portal)), 3 ether);
  }

  function test_GivenTwoWithdrawals_WhenExecutedOneByOne_ThenEachSettles()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-two")
  {
    bytes memory processDataA = _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    bytes memory processDataB = _buildWithdrawal(RECIPIENT_B, 200 ether, 10 ether, 3 ether, bytes32(uint256(0xB1B)), 2);
    underlying.mint(address(portal), 300 ether);

    vm.startPrank(PROCESSOR);
    executor.execute(ITippedPortal(address(portal)), processDataA, 5 ether);
    executor.execute(ITippedPortal(address(portal)), processDataB, 10 ether);
    vm.stopPrank();

    assertEq(underlying.balanceOf(RECIPIENT_A), 95 ether);
    assertEq(underlying.balanceOf(RECIPIENT_B), 187 ether);
    assertEq(underlying.balanceOf(PROCESSOR), 15 ether);
    assertEq(underlying.balanceOf(address(portal)), 3 ether);
  }

  function test_GivenAlreadyClaimedWithdrawal_WhenExecute_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-replay")
  {
    bytes memory processDataA = _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    bytes memory processDataB = _buildWithdrawal(RECIPIENT_B, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 2);
    underlying.mint(address(portal), 200 ether);

    vm.prank(PROCESSOR);
    executor.execute(ITippedPortal(address(portal)), processDataA, 0);

    vm.expectRevert(CoreErrors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    vm.prank(PROCESSOR);
    executor.execute(ITippedPortal(address(portal)), processDataB, 0);
  }

  function test_GivenTipMismatch_WhenExecute_ThenReverts() external {
    bytes memory processData = abi.encodeWithSelector(IOxidePortal.processWithdrawal.selector);
    vm.mockCall(address(portal), processData, abi.encode(5 ether));

    vm.expectRevert(PeripheryErrors.PlainWithdrawalExecutor__TipMismatch.selector);
    executor.execute(ITippedPortal(address(portal)), processData, 0);
  }

  function test_GivenPayoutBelowMinimum_WhenExecute_ThenRevertsAtomically()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-min")
  {
    bytes memory processData = _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 100 ether);

    vm.expectRevert(
      abi.encodeWithSelector(PeripheryErrors.PlainWithdrawalExecutor__InsufficientPayout.selector, 5 ether, 5 ether + 1)
    );
    vm.prank(PROCESSOR);
    executor.execute(ITippedPortal(address(portal)), processData, 5 ether + 1);

    assertEq(underlying.balanceOf(RECIPIENT_A), 0);
    assertEq(underlying.balanceOf(address(portal)), 100 ether);
  }
}
