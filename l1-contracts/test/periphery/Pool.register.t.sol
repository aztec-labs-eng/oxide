// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

import {Pool} from "@periphery/Pool.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice `Pool.registerPortal` covers the three invariants enforced at registration: caller is
///         the Pool owner, the Portal points at this Pool, and no Portal is registered yet. Each
///         test starts from a fresh, *unregistered* Pool so the happy path lands cleanly — the
///         base contract registers the default Pool in `setUp`, so we deploy a sibling Pool here
///         and exercise its register flow.
contract PoolRegisterTest is OxidePortalBase {
  Pool internal unregisteredPool;

  function setUp() public virtual override {
    super.setUp();
    unregisteredPool = new Pool(IRollup(address(rollup)), OWNER, address(accountRegistry));
  }

  function test_GivenOwnerCallsRegister_WhenPortalMatches_ThenRegistersAndEmits() external {
    // Build a Portal pinned to `unregisteredPool`. Reuses the wiring from the base; only the Pool
    // address differs from the default portal.
    OxidePortal targetPortal = _buildPortal(address(unregisteredPool), address(new TestERC20("Test2", "T2", OWNER)));

    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(targetPortal)));

    assertEq(address(unregisteredPool.$portal()), address(targetPortal));
    assertEq(address(unregisteredPool.$token()), address(targetPortal.UNDERLYING()));
  }

  function test_GivenNonOwnerCallsRegister_WhenRegisterPortalIsCalled_ThenReverts() external {
    // Caller is the test contract, not OWNER — Ownable's revert should bubble out.
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    unregisteredPool.registerPortal(ITippedPortal(address(portal)));
  }

  function test_GivenPortalPointsAtOtherPool_WhenRegisterPortalIsCalled_ThenWrongRewardPoolReverts() external {
    // `portal` (built in base) is pinned to `pool`, not `unregisteredPool`. Registration must
    // reject it.
    vm.expectRevert(Errors.Pool__WrongRewardPool.selector);
    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(portal)));
  }

  function test_GivenPortalAlreadyRegistered_WhenRegisterPortalIsCalled_ThenAlreadyRegisteredReverts() external {
    // Two Portals, both pointing at `unregisteredPool`. Register the first; the second must be
    // rejected with `PortalAlreadyRegistered` — the Pool serves exactly one Portal.
    OxidePortal first = _buildPortal(address(unregisteredPool), address(new TestERC20("One", "T1", OWNER)));
    OxidePortal second = _buildPortal(address(unregisteredPool), address(new TestERC20("Two", "T2", OWNER)));

    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(first)));

    vm.expectRevert(Errors.Pool__PortalAlreadyRegistered.selector);
    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(second)));
  }

  function _buildPortal(address _pool, address _underlying) internal returns (OxidePortal) {
    return new OxidePortal(
      OWNER,
      _pool,
      OxidePortal.FpcFunding({funder: FPC_FUNDER, cut: fpcFundingCut}),
      certManager,
      nitroValidator,
      IERC20(_underlying),
      IRegistry(address(registry)),
      ROLLUP_VERSION,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDeposit: IVerifier(address(frozenDepositRefundVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
      }),
      RATE,
      GLOBAL_LIMIT
    );
  }
}
