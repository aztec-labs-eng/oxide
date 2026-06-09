// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideTestERC20} from "@shared-l1/mocks/OxideTestERC20.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

import {Pool} from "@atlatl/Pool.sol";
import {SubsidyManager} from "@atlatl/SubsidyManager.sol";
import {ITippedPortal} from "@atlatl/interfaces/ITippedPortal.sol";
import {TEEPortal} from "@oxide/TEEPortal.sol";

import {TEEPortalBase} from "@test/oxide/TEEPortalBase.t.sol";

/// @notice `Pool.registerPortal` covers the three invariants enforced at registration: caller is
///         the Pool owner, the Portal points at this Pool, and the underlying token is not yet
///         claimed by another registered Portal. Each test starts from a fresh, *unregistered*
///         Pool so the happy path lands cleanly — the base contract registers the default Pool
///         in `setUp`, so we deploy a sibling Pool here and exercise its register flow.
contract PoolRegisterTest is TEEPortalBase {
  Pool internal unregisteredPool;

  function setUp() public virtual override {
    super.setUp();
    unregisteredPool = new Pool(subsidyManager, OWNER);
  }

  function test_GivenOwnerCallsRegister_WhenPortalMatches_ThenRegistersAndEmits() external {
    // Build a Portal pinned to `unregisteredPool`. Reuses the wiring from the base; only the Pool
    // address differs from the default portal.
    TEEPortal targetPortal = _buildPortal(address(unregisteredPool), address(new OxideTestERC20("Test2", "T2", OWNER)));

    vm.expectEmit(true, true, true, true, address(unregisteredPool));
    emit Pool.PortalRegistered(address(targetPortal), address(targetPortal.UNDERLYING()));

    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(targetPortal)));

    assertTrue(unregisteredPool.$isRegistered(ITippedPortal(address(targetPortal))));
    assertEq(address(unregisteredPool.$portalFor(targetPortal.UNDERLYING())), address(targetPortal));
    assertEq(
      address(unregisteredPool.$tokenOf(ITippedPortal(address(targetPortal)))), address(targetPortal.UNDERLYING())
    );
  }

  function test_GivenNonOwnerCallsRegister_WhenRegisterPortalIsCalled_ThenReverts() external {
    // Caller is the test contract, not OWNER — Ownable's revert should bubble out.
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    unregisteredPool.registerPortal(ITippedPortal(address(portal)));
  }

  function test_GivenPortalPointsAtOtherPool_WhenRegisterPortalIsCalled_ThenWrongRewardPoolReverts() external {
    // `portal` (built in base) is pinned to `pool`, not `unregisteredPool`. Registration must
    // reject it.
    vm.expectRevert(Pool.WrongRewardPool.selector);
    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(portal)));
  }

  function test_GivenTokenAlreadyClaimed_WhenRegisterPortalIsCalled_ThenAlreadyRegisteredReverts() external {
    // Two Portals over the *same* underlying token, both pointing at `unregisteredPool`. Register
    // the first; the second must be rejected with `PortalAlreadyRegisteredForToken`.
    OxideTestERC20 sharedToken = new OxideTestERC20("Shared", "SH", OWNER);
    TEEPortal first = _buildPortal(address(unregisteredPool), address(sharedToken));
    TEEPortal second = _buildPortal(address(unregisteredPool), address(sharedToken));

    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(first)));

    vm.expectRevert(Pool.PortalAlreadyRegisteredForToken.selector);
    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(second)));
  }

  function _buildPortal(address _pool, address _underlying) internal returns (TEEPortal) {
    return new TEEPortal(
      OWNER,
      _pool,
      certManager,
      nitroValidator,
      IERC20(_underlying),
      TEEPortal.AztecWiring({
        inbox: IInbox(address(inbox)),
        outbox: IOutbox(address(outbox)),
        rollup: IRollup(address(rollup)),
        registry: IRegistry(address(registry)),
        frozenNotesRefundVerifier: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDepositRefundVerifier: IVerifier(address(frozenDepositRefundVerifier)),
        unprocessedDepositRefundVerifier: IVerifier(address(unprocessedDepositRefundVerifier)),
        rollupVersion: ROLLUP_VERSION
      }),
      RATE,
      GLOBAL_LIMIT,
      TX_LIMIT
    );
  }
}
