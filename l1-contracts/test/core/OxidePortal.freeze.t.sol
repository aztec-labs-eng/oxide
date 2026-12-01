// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {OxidePortalBase, PortalHarness} from "@test/core/OxidePortalBase.t.sol";
import {VerifiedOxidePortalBase} from "@test/core/VerifiedOxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";

abstract contract PortalFreezeSuite is PortalHarness {
  function test_GivenRollupIsCanonical_WhenFreezeIsCalled() external {
    vm.expectRevert(Errors.OxidePortal__RollupStillCanonical.selector);
    vm.prank(USER);
    portal.freeze();
  }

  function test_GivenRollupIsNonCanonical_WhenFreezeIsCalled() external givenRollupIsNonCanonical {
    _setCheckpoint(4);
    outbox.setRoot(4, 1, bytes32(uint256(0xAA)));
    outbox.setRoot(4, 3, bytes32(uint256(0xBB)));

    vm.expectEmit(true, true, true, true, address(portal));
    emit Frozen(DEFAULT_CHECKPOINT_NUMBER, 4, DEFAULT_ARCHIVE_ROOT, 3);

    vm.prank(USER);
    portal.freeze();

    assertTrue(portal.$frozen());
    assertEq(portal.$freezeCheckpointNumber(), DEFAULT_CHECKPOINT_NUMBER);
    assertEq(portal.$freezeEpochNumber(), 4);
    assertEq(portal.$freezeArchive(), DEFAULT_ARCHIVE_ROOT);
    assertEq(portal.$freezeCheckpointCount(), 3);
  }

  function test_GivenPortalIsAlreadyFrozen_WhenFreezeIsCalled() external givenPortalIsFrozen {
    vm.expectRevert(Errors.OxidePortal__AlreadyFrozen.selector);
    vm.prank(USER);
    portal.freeze();
  }
}

contract OxidePortalFreezeTest is OxidePortalBase, PortalFreezeSuite {}

contract VerifiedOxidePortalFreezeTest is VerifiedOxidePortalBase, PortalFreezeSuite {}
