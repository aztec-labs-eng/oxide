// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

/// @notice Coverage for the single-exit Pool relay.
contract PoolRelayExitTest is OxidePortalBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT = address(0xA1);

  function test_GivenValidWithdrawal_WhenRelayExit_ThenSettlesRecipientAndProcessor()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-ok")
  {
    bytes memory processData = _buildWithdrawal(RECIPIENT, 100 ether, 5 ether, 3 ether, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 100 ether);

    vm.prank(PROCESSOR);
    uint256 processorTip = pool.relayExit(processData);

    assertEq(processorTip, 5 ether);
    assertEq(underlying.balanceOf(RECIPIENT), 92 ether);
    assertEq(underlying.balanceOf(PROCESSOR), 5 ether);
    assertEq(underlying.balanceOf(address(portal)), 3 ether);
  }

  function test_GivenPortalFailure_WhenRelayExit_ThenCompleteCallReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-revert")
  {
    bytes memory processData = _buildWithdrawal(RECIPIENT, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 1 ether);

    vm.expectRevert();
    vm.prank(PROCESSOR);
    pool.relayExit(processData);

    assertEq(underlying.balanceOf(RECIPIENT), 0);
    assertEq(underlying.balanceOf(PROCESSOR), 0);
    assertEq(underlying.balanceOf(address(portal)), 1 ether);
  }

  function test_GivenUserFundedTip_WhenRelayExit_ThenItPaysOnlyTheTip()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-mismatch")
  {
    bytes memory processData = _buildWithdrawal(RECIPIENT, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 100 ether);

    vm.prank(PROCESSOR);
    uint256 processorTip = pool.relayExit(processData);

    assertEq(processorTip, 5 ether);
    assertEq(underlying.balanceOf(RECIPIENT), 95 ether);
    assertEq(underlying.balanceOf(PROCESSOR), 5 ether);
    assertEq(underlying.balanceOf(address(portal)), 0);
  }
}
