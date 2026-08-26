// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

import {DepositRouter} from "@periphery/DepositRouter.sol";
import {FeeLib} from "@periphery/FeeLib.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {FakeTippedPortal} from "@test/fixtures/FakeTippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Covers the Portal, token, and AccountRegistry values pinned by the DepositRouter constructor.
contract DepositRouterConstructorTest is OxidePortalBase {
  function test_GivenPortal_WhenConstructed_ThenBindsPortalAndToken() external {
    TestERC20 token = new TestERC20("Test2", "T2", OWNER);
    OxidePortal targetPortal = _buildPortal(address(token));

    DepositRouter freshDepositRouter = new DepositRouter(
      IRollup(address(rollup)), address(accountRegistry), IOxidePortal(address(targetPortal)), FeeLib.DEPOSIT_FEE
    );

    assertEq(address(freshDepositRouter.PORTAL()), address(targetPortal));
    assertEq(address(freshDepositRouter.TOKEN()), address(targetPortal.UNDERLYING()));
    assertEq(freshDepositRouter.DEPOSIT_FEE(), FeeLib.DEPOSIT_FEE);
  }

  function test_GivenZeroTokenPortal_WhenConstructed_ThenInvalidTokenReverts() external {
    FakeTippedPortal zeroTokenPortal = new FakeTippedPortal(IERC20(address(0)));

    vm.expectRevert(Errors.DepositRouter__InvalidToken.selector);
    new DepositRouter(
      IRollup(address(rollup)), address(accountRegistry), IOxidePortal(address(zeroTokenPortal)), FeeLib.DEPOSIT_FEE
    );
  }

  function test_GivenZeroAccountRegistry_WhenConstructed_ThenMissingAccountRegistryReverts() external {
    vm.expectRevert(Errors.DepositRouter__MissingAccountRegistry.selector);
    new DepositRouter(IRollup(address(rollup)), address(0), IOxidePortal(address(portal)), FeeLib.DEPOSIT_FEE);
  }

  function _buildPortal(address _underlying) internal returns (OxidePortal) {
    return new OxidePortal(
      OWNER,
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
