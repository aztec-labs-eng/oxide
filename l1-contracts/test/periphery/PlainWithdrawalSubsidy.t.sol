// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Ownable} from "@oz/access/Ownable.sol";

import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

contract PlainWithdrawalSubsidyTest is OxidePortalBase {
  PlainWithdrawalSubsidy internal fm;
  MockV3Aggregator internal priceFeed;

  IExecutor.Flow internal constant WITHDRAWAL = IExecutor.Flow.Withdrawal;

  address internal constant EXECUTOR = address(0xE5EC);

  function setUp() public virtual override {
    super.setUp();
    priceFeed = new MockV3Aggregator(8, 3000e8);
    fm = new PlainWithdrawalSubsidy(
      OWNER,
      underlying,
      address(portal),
      EXECUTOR,
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(priceFeed))
    );
    underlying.mint(address(fm), 1_000_000 ether);
  }

  function test_GivenConstructed_ThenImmutablesAreWired() external view {
    assertEq(fm.PORTAL(), address(portal));
    assertEq(fm.EXECUTOR(), EXECUTOR);
    assertEq(fm.OPERATION_EXECUTOR_CODEHASH(), address(operationExecutor).codehash);
    assertEq(address(fm.TOKEN()), address(underlying));
    assertEq(fm.TOKEN_DECIMALS(), 18);
    assertEq(address(fm.PRICE_FEED()), address(priceFeed));
    assertEq(fm.owner(), OWNER);
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new PlainWithdrawalSubsidy(
      address(0),
      underlying,
      address(portal),
      EXECUTOR,
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(priceFeed))
    );
  }

  function test_GivenFeedWithoutCode_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.PlainWithdrawalSubsidy__FeedWithoutCode.selector);
    new PlainWithdrawalSubsidy(
      OWNER, underlying, address(portal), EXECUTOR, _operationExecutorCodeHash(), AggregatorV3Interface(address(0xFEED))
    );
  }

  function test_GivenFeedWithout8Decimals_WhenConstructed_ThenReverts() external {
    MockV3Aggregator feed18 = new MockV3Aggregator(18, 3000e18);
    vm.expectRevert(abi.encodeWithSelector(Errors.PlainWithdrawalSubsidy__UnexpectedFeedDecimals.selector, 18));
    new PlainWithdrawalSubsidy(
      OWNER, underlying, address(portal), EXECUTOR, _operationExecutorCodeHash(), AggregatorV3Interface(address(feed18))
    );
  }

  function test_GivenZeroExecutor_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.PlainWithdrawalSubsidy__ZeroExecutor.selector);
    new PlainWithdrawalSubsidy(
      OWNER,
      underlying,
      address(portal),
      address(0),
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(priceFeed))
    );
  }

  function test_GivenNonOwner_WhenSetFlowPricing_ThenReverts() external {
    PlainWithdrawalSubsidy.FlowPricing memory p;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setFlowPricing(WITHDRAWAL, p);
  }

  function test_GivenOwner_WhenSetFlowPricing_ThenRoundTrips() external {
    _setFlowPricing(WITHDRAWAL, 2 gwei, 60 ether);

    (uint256 startPriceWei, uint256 maxSubsidy) = fm.$flowPricing(WITHDRAWAL);
    assertEq(startPriceWei, 2 gwei);
    assertEq(maxSubsidy, 60 ether);
  }

  function test_GivenAFlow_ThenItsGasCeilingIsTheConstantForThatFlow() external view {
    assertEq(fm.exitGasCeiling(IExecutor.Flow.Withdrawal), fm.WITHDRAWAL_GAS_CEILING());
    assertEq(fm.exitGasCeiling(IExecutor.Flow.FrozenNotesRefund), fm.FROZEN_NOTES_REFUND_GAS_CEILING());
    assertEq(fm.exitGasCeiling(IExecutor.Flow.FrozenDepositsRefund), fm.FROZEN_DEPOSITS_REFUND_GAS_CEILING());
    assertEq(fm.exitGasCeiling(IExecutor.Flow.UnprocessedDepositRefund), fm.UNPROCESSED_DEPOSIT_REFUND_GAS_CEILING());
  }

  function test_GivenNonOwner_WhenDefund_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.defund();
  }

  function test_GivenOwner_WhenDefund_ThenSweepsFullBalanceToOwner() external {
    uint256 reserve = underlying.balanceOf(address(fm));
    assertGt(reserve, 0, "the withdrawal subsidy should start funded");
    uint256 ownerBefore = underlying.balanceOf(OWNER);

    vm.prank(OWNER);
    fm.defund();

    assertEq(underlying.balanceOf(address(fm)), 0, "reserve drained");
    assertEq(underlying.balanceOf(OWNER), ownerBefore + reserve, "reserve moved to owner");
  }

  function test_GivenEmptyReserve_WhenDefund_ThenNoop() external {
    vm.prank(OWNER);
    fm.defund();
    uint256 ownerBefore = underlying.balanceOf(OWNER);

    vm.prank(OWNER);
    fm.defund();

    assertEq(underlying.balanceOf(address(fm)), 0);
    assertEq(underlying.balanceOf(OWNER), ownerBefore);
  }

  function _operationExecutorCodeHash() internal view returns (bytes32) {
    return address(operationExecutor).codehash;
  }

  function _setFlowPricing(IExecutor.Flow _flow, uint256 _startPriceWei, uint256 _maxSubsidy) internal {
    vm.prank(OWNER);
    fm.setFlowPricing(
      _flow, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: _startPriceWei, maxSubsidy: _maxSubsidy})
    );
  }
}
