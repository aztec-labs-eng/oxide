// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors as PeripheryErrors} from "@periphery/Errors.sol";

/// @notice Coverage for the single-exit Pool relay.
contract PoolRelayExitTest is OxidePortalBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT = address(0xA1);

  function test_GivenValidWithdrawal_WhenRelayExit_ThenSettlesRecipientAndProcessor()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-ok")
  {
    Pool.ProcessWithdrawalRequest memory request =
      _buildWithdrawal(RECIPIENT, 100 ether, 5 ether, 3 ether, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 100 ether);

    vm.prank(PROCESSOR);
    uint256 subsidy = pool.relayExit(address(portal), withdrawalSubsidyManager, request);

    assertEq(subsidy, 0);
    assertEq(underlying.balanceOf(RECIPIENT), 92 ether);
    assertEq(underlying.balanceOf(PROCESSOR), 5 ether);
    assertEq(underlying.balanceOf(address(portal)), 3 ether);
  }

  function test_GivenMissingSubsidyManager_WhenRelayExit_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-no-manager")
  {
    Pool.ProcessWithdrawalRequest memory request =
      _buildWithdrawal(RECIPIENT, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);

    vm.expectRevert(PeripheryErrors.Pool__MissingSubsidyManager.selector);
    vm.prank(PROCESSOR);
    pool.relayExit(address(portal), IWithdrawalSubsidyManager(address(0)), request);
  }

  function test_GivenPortalFailure_WhenRelayExit_ThenCompleteCallReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-revert")
  {
    Pool.ProcessWithdrawalRequest memory request =
      _buildWithdrawal(RECIPIENT, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 1 ether);

    vm.expectRevert();
    vm.prank(PROCESSOR);
    pool.relayExit(address(portal), withdrawalSubsidyManager, request);

    assertEq(underlying.balanceOf(RECIPIENT), 0);
    assertEq(underlying.balanceOf(PROCESSOR), 0);
    assertEq(underlying.balanceOf(address(portal)), 1 ether);
  }

  function test_GivenContextMismatch_WhenRelayExit_ThenCompleteCallReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-mismatch")
  {
    Pool.ProcessWithdrawalRequest memory request =
      _buildWithdrawal(RECIPIENT, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    request.subsidyContext.tip = 4 ether;
    underlying.mint(address(portal), 100 ether);

    vm.expectRevert(PeripheryErrors.Pool__ContextMismatch.selector);
    vm.prank(PROCESSOR);
    pool.relayExit(address(portal), withdrawalSubsidyManager, request);

    assertEq(underlying.balanceOf(RECIPIENT), 0);
    assertEq(underlying.balanceOf(PROCESSOR), 0);
    assertEq(underlying.balanceOf(address(portal)), 100 ether);
  }
}
