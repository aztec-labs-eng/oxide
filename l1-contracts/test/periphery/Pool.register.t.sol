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

contract PoolRegisterTest is OxidePortalBase {
  Pool internal unregisteredPool;

  function setUp() public virtual override {
    super.setUp();
    unregisteredPool = new Pool(IRollup(address(rollup)), OWNER, address(nameRegistry));
  }

  function test_GivenOwnerCallsRegister_WhenPortalMatches_ThenRegistersAndEmits() external {
    OxidePortal targetPortal = _buildPortal(address(unregisteredPool), address(new TestERC20("Test2", "T2", OWNER)));

    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(targetPortal)));

    assertEq(address(unregisteredPool.$portalFor(targetPortal.UNDERLYING())), address(targetPortal));
    assertEq(
      address(unregisteredPool.$tokenOf(ITippedPortal(address(targetPortal)))), address(targetPortal.UNDERLYING())
    );
  }

  function test_GivenNonOwnerCallsRegister_WhenRegisterPortalIsCalled_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    unregisteredPool.registerPortal(ITippedPortal(address(portal)));
  }

  function test_GivenPortalPointsAtOtherPool_WhenRegisterPortalIsCalled_ThenWrongRewardPoolReverts() external {
    vm.expectRevert(Errors.Pool__WrongRewardPool.selector);
    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(portal)));
  }

  function test_GivenTokenAlreadyClaimed_WhenRegisterPortalIsCalled_ThenAlreadyRegisteredReverts() external {
    TestERC20 sharedToken = new TestERC20("Shared", "SH", OWNER);
    OxidePortal first = _buildPortal(address(unregisteredPool), address(sharedToken));
    OxidePortal second = _buildPortal(address(unregisteredPool), address(sharedToken));

    vm.prank(OWNER);
    unregisteredPool.registerPortal(ITippedPortal(address(first)));

    vm.expectRevert(Errors.Pool__PortalAlreadyRegisteredForToken.selector);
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
