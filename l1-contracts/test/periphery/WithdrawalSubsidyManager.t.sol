// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";

contract WithdrawalSubsidyManagerTest is OxidePortalBase {
  uint256 internal constant SUBSIDY_PER_PROVER_CLAIM = 0.05 ether;

  WithdrawalSubsidyManager internal manager;

  function setUp() public override {
    super.setUp();
    manager = new WithdrawalSubsidyManager(OWNER, address(portal), address(depositRouter));
    underlying.mint(address(manager), 1_000_000 ether);
  }

  function test_GivenConstructed_ThenImmutablesMatchInputs() external view {
    assertEq(manager.PORTAL(), address(portal));
    assertEq(manager.DEPOSIT_ROUTER(), address(depositRouter));
    assertEq(address(manager.TOKEN()), address(underlying));
    assertEq(manager.owner(), OWNER);
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new WithdrawalSubsidyManager(address(0), address(portal), address(depositRouter));
  }

  function test_GivenNonOwner_WhenSetPricing_ThenReverts() external {
    WithdrawalSubsidyManager.Pricing memory pricing;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    manager.setPricing(pricing);
  }

  function test_GivenOwner_WhenSetPricing_ThenRoundTrips() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    assertEq(manager.$subsidyPerProverClaim(), SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenProverBatch_WhenQuoted_ThenPaysPerClaim() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    assertEq(manager.batchProverSubsidy(3), 3 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenEmptyProverBatch_WhenQuoted_ThenReturnsZero() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    assertEq(manager.batchProverSubsidy(0), 0);
  }

  function test_GivenInsufficientReserve_WhenQuoted_ThenCapsToReserve() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    deal(address(underlying), address(manager), 2 * SUBSIDY_PER_PROVER_CLAIM);
    assertEq(manager.batchProverSubsidy(3), 2 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenNonDepositRouterCaller_WhenReleaseCalled_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__UnauthorizedDepositRouter.selector);
    manager.release(IERC20(address(underlying)), 1, address(this));
  }

  function test_GivenWrongToken_WhenReleaseCalled_ThenReverts() external {
    IERC20 wrongToken = IERC20(address(new OxideMock()));
    vm.prank(address(depositRouter));
    vm.expectRevert(Errors.WithdrawalSubsidyManager__WrongToken.selector);
    manager.release(wrongToken, 1, address(this));
  }

  function test_GivenDepositRouterCallerAndCorrectToken_WhenReleaseCalled_ThenTransfers() external {
    vm.prank(address(depositRouter));
    manager.release(IERC20(address(underlying)), 1 ether, address(this));
    assertEq(underlying.balanceOf(address(this)), 1 ether);
  }

  function test_GivenNonOwner_WhenDefund_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    manager.defund();
  }

  function test_GivenOwner_WhenDefund_ThenSweepsReserve() external {
    uint256 reserve = underlying.balanceOf(address(manager));
    uint256 ownerBefore = underlying.balanceOf(OWNER);

    vm.prank(OWNER);
    manager.defund();

    assertEq(underlying.balanceOf(address(manager)), 0);
    assertEq(underlying.balanceOf(OWNER), ownerBefore + reserve);
  }

  function _setProverPricing(uint256 _subsidyPerProverClaim) internal {
    vm.prank(OWNER);
    manager.setPricing(WithdrawalSubsidyManager.Pricing({subsidyPerProverClaim: _subsidyPerProverClaim}));
  }
}

contract OxideMock {
  function transfer(address, uint256) external pure returns (bool) {
    return true;
  }
}
