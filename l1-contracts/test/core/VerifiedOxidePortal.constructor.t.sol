// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {VerifiedOxidePortalBase} from "@test/core/VerifiedOxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";

contract VerifiedOxidePortalConstructorTest is VerifiedOxidePortalBase {
  function test_WhenDeployed_ThenStoresTheTeeRegistry() external view {
    assertEq(address(portal.TEE_REGISTRY()), address(teeRegistry));
  }

  function test_WhenDeployed_ThenReadsTheL2TokenFromItsDeployer() external view {
    assertEq(portal.L2_TOKEN(), L2_TOKEN);
  }

  function test_GivenZeroDepositAuth_WhenDeployed_ThenReverts() external {
    vm.expectRevert(Errors.VerifiedPortal__ZeroDepositAuth.selector);
    _buildPortal(address(underlying), bytes32(0));
  }

  function test_WhenDeployed_ThenTakesNoDeposit() external {
    vm.expectRevert(Errors.VerifiedPortal__AmountAboveCap.selector);
    vm.prank(USER);
    portal.deposit(bytes32(uint256(1)), 10 ether);
  }
}
