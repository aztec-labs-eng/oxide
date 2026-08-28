// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {SIPAV1ResolutionProfile} from "@periphery/SIPAV1ResolutionProfile.sol";
import {OpaqueRecord} from "@periphery/interfaces/IAccountRegistry.sol";
import {Errors} from "@periphery/Errors.sol";

contract ResolverOperatorProfileTest is AccountRegistryTestBase {
  function test_setOperatorProfileStoresOpaqueDataAndRevision() public view {
    OpaqueRecord memory record = registry.getOperatorProfileRecord(resolverOperatorAddr, profileId);
    assertEq(record.revision, 1);
    assertEq(record.data, abi.encode(_operatorFixture()));
  }

  function test_setOperatorProfileReplacesFullBlob() public {
    SIPAV1ResolutionProfile.OperatorRecord memory operator = _operatorFixture();
    operator.url = "https://new.example.com";
    vm.prank(resolverOperatorAddr);
    registry.setOperatorProfile(profileId, abi.encode(operator));

    OpaqueRecord memory record = registry.getOperatorProfileRecord(resolverOperatorAddr, profileId);
    assertEq(record.revision, 2);
    assertEq(record.data, abi.encode(operator));
  }

  function test_setOperatorProfileRejectsInvalidData() public {
    SIPAV1ResolutionProfile.OperatorRecord memory operator = _operatorFixture();
    operator.url = "";
    vm.expectRevert(Errors.AccountRegistry__ProfileCallFailed.selector);
    vm.prank(resolverOperatorAddr);
    registry.setOperatorProfile(profileId, abi.encode(operator));
  }

  function test_operatorProfilesAreScopedBySender() public {
    address other = makeAddr("otherOperator");
    vm.prank(other);
    registry.setOperatorProfile(profileId, abi.encode(_operatorFixture()));
    assertEq(registry.getOperatorProfileRecord(other, profileId).revision, 1);
    assertEq(registry.getOperatorProfileRecord(resolverOperatorAddr, profileId).revision, 1);
  }
}
