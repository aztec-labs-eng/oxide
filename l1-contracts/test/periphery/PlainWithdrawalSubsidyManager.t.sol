// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {PlainWithdrawalSubsidyManager} from "@periphery/PlainWithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

contract PlainWithdrawalSubsidyManagerPortal {
  IERC20 public immutable UNDERLYING;

  constructor(IERC20 _underlying) {
    UNDERLYING = _underlying;
  }
}

contract PlainWithdrawalSubsidyManagerTest is Test {
  address internal constant OWNER = address(0xA11CE);
  address internal constant RECIPIENT = address(0xBEEF);
  int256 internal constant ETH_USD = 2500e8;
  uint256 internal constant GAS_PRICE = 1 gwei;
  uint256 internal constant QUOTE = 0.15 ether;

  TestERC20 internal token;
  PlainWithdrawalSubsidyManagerPortal internal portal;
  PlainWithdrawalExecutor internal executor;
  MockV3Aggregator internal feed;
  PlainWithdrawalSubsidyManager internal manager;

  function setUp() public {
    vm.fee(GAS_PRICE);
    vm.txGasPrice(GAS_PRICE);
    token = new TestERC20("Asset", "AST", address(this));
    portal = new PlainWithdrawalSubsidyManagerPortal(token);
    executor = new PlainWithdrawalExecutor(IOxidePortal(address(portal)));
    feed = new MockV3Aggregator(8, ETH_USD);
    manager = new PlainWithdrawalSubsidyManager(OWNER, IOxidePortal(address(portal)), executor, feed);
  }

  function test_GivenConstructed_WhenRead_ThenItPinsPortalTokenAndExecutor() external view {
    assertEq(manager.PORTAL(), address(portal));
    assertEq(manager.EXECUTOR(), address(executor));
    assertEq(address(manager.TOKEN()), address(token));
    assertEq(address(manager.PRICE_FEED()), address(feed));
  }

  function test_GivenInvalidBindings_WhenConstructed_ThenItReverts() external {
    vm.expectRevert(Errors.PlainWithdrawalSubsidyManager__InvalidPortal.selector);
    new PlainWithdrawalSubsidyManager(OWNER, IOxidePortal(makeAddr("portal")), executor, feed);

    vm.expectRevert(Errors.PlainWithdrawalSubsidyManager__InvalidExecutor.selector);
    new PlainWithdrawalSubsidyManager(
      OWNER, IOxidePortal(address(portal)), PlainWithdrawalExecutor(makeAddr("executor")), feed
    );

    vm.expectRevert(Errors.PlainWithdrawalSubsidyManager__FeedWithoutCode.selector);
    new PlainWithdrawalSubsidyManager(
      OWNER, IOxidePortal(address(portal)), executor, AggregatorV3Interface(makeAddr("feed"))
    );
  }

  function test_GivenOwner_WhenConfigured_ThenItStoresTheCap() external {
    _configure(123);

    assertEq(manager.$plainWithdrawalConfig(), 123);
  }

  function test_GivenNonOwner_WhenConfigured_ThenItReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    manager.setPlainWithdrawalConfig(123);
  }

  function test_GivenConfiguredAndFundedManager_WhenClaimed_ThenItPaysTheBaseFeeQuote() external {
    _configure(type(uint128).max);
    _fund(1 ether);
    vm.txGasPrice(GAS_PRICE);

    vm.prank(address(executor));
    uint256 subsidy = manager.claimPlainWithdrawalSubsidy(RECIPIENT);

    assertEq(subsidy, QUOTE);
    assertEq(token.balanceOf(RECIPIENT), QUOTE);
    assertEq(token.balanceOf(address(manager)), 1 ether - QUOTE);
  }

  function test_GivenConfiguredMax_WhenQuoted_ThenItCapsTheDonation() external {
    _configure(0.1 ether);
    _fund(10 ether);
    vm.txGasPrice(GAS_PRICE);

    assertEq(manager.plainWithdrawalSubsidy(), 0.1 ether);
  }

  function test_GivenExhaustedManager_WhenClaimed_ThenItReturnsZero() external {
    _configure(type(uint128).max);
    vm.txGasPrice(GAS_PRICE);

    vm.prank(address(executor));
    assertEq(manager.claimPlainWithdrawalSubsidy(RECIPIENT), 0);
  }

  function test_GivenDisabledManager_WhenQuoted_ThenItReturnsZero() external {
    _fund(1 ether);
    vm.txGasPrice(GAS_PRICE);

    assertEq(manager.plainWithdrawalSubsidy(), 0);
  }

  function test_GivenNonpositiveOrStalePrice_WhenQuoted_ThenItReturnsZero() external {
    _configure(type(uint128).max);
    _fund(1 ether);
    vm.txGasPrice(GAS_PRICE);

    feed.setAnswer(0);
    assertEq(manager.plainWithdrawalSubsidy(), 0);

    feed.setAnswer(-1);
    assertEq(manager.plainWithdrawalSubsidy(), 0);

    feed.setAnswer(ETH_USD);
    vm.warp(2 hours);
    feed.setUpdatedAt(block.timestamp - 1 hours - 1);
    assertEq(manager.plainWithdrawalSubsidy(), 0);
  }

  function test_GivenFuturePriceTimestamp_WhenQuoted_ThenItReturnsZero() external {
    _configure(type(uint128).max);
    _fund(1 ether);
    vm.txGasPrice(GAS_PRICE);
    feed.setUpdatedAt(block.timestamp + 1);

    assertEq(manager.plainWithdrawalSubsidy(), 0);
  }

  function test_GivenUnauthorizedCaller_WhenClaimed_ThenItReverts() external {
    vm.expectRevert(Errors.PlainWithdrawalSubsidyManager__UnauthorizedExecutor.selector);
    manager.claimPlainWithdrawalSubsidy(RECIPIENT);
  }

  function test_GivenZeroRecipient_WhenClaimed_ThenItReverts() external {
    vm.prank(address(executor));
    vm.expectRevert(Errors.PlainWithdrawalSubsidyManager__ZeroTipRecipient.selector);
    manager.claimPlainWithdrawalSubsidy(address(0));
  }

  function test_GivenExecutorForAnotherPortal_WhenConstructed_ThenItReverts() external {
    PlainWithdrawalSubsidyManagerPortal otherPortal = new PlainWithdrawalSubsidyManagerPortal(token);
    PlainWithdrawalExecutor otherExecutor = new PlainWithdrawalExecutor(IOxidePortal(address(otherPortal)));

    vm.expectRevert(Errors.PlainWithdrawalSubsidyManager__WrongPortal.selector);
    new PlainWithdrawalSubsidyManager(OWNER, IOxidePortal(address(portal)), otherExecutor, feed);
  }

  function test_GivenConservativeModel_WhenQuoted_ThenItDoesNotExceedTheModeledGasCost() external {
    _configure(type(uint128).max);
    _fund(1 ether);
    vm.txGasPrice(GAS_PRICE);

    assertEq(manager.plainWithdrawalSubsidy(), manager.MODELED_PLAIN_WITHDRAWAL_GAS() * GAS_PRICE * 2500);
    assertEq(manager.plainWithdrawalSubsidy(), QUOTE);
  }

  function test_GivenPriorityFee_WhenQuoted_ThenItPricesOnlyTheBurnedBaseFee() external {
    _configure(type(uint128).max);
    _fund(1 ether);
    vm.txGasPrice(10 * GAS_PRICE);

    assertEq(manager.plainWithdrawalSubsidy(), QUOTE);
  }

  function test_GivenOwner_WhenDefundCalled_ThenItTransfersTheFullDonation() external {
    _fund(1 ether);

    vm.prank(OWNER);
    manager.defund();

    assertEq(token.balanceOf(OWNER), 1 ether);
    assertEq(token.balanceOf(address(manager)), 0);
  }

  function test_GivenNonOwner_WhenDefundCalled_ThenItReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    manager.defund();
  }

  function _configure(uint128 _maxSubsidy) internal {
    vm.prank(OWNER);
    manager.setPlainWithdrawalConfig(_maxSubsidy);
  }

  function _fund(uint256 _amount) internal {
    token.mint(address(manager), _amount);
  }
}
