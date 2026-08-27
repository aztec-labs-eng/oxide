// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

contract WithdrawalSubsidyManagerTest is OxidePortalBase {
  address internal constant EXECUTOR = address(0xEEC);
  uint256 internal constant START_WEI = 2 gwei;
  uint256 internal constant GAS_PRICE_WEI = 10 gwei;
  uint256 internal constant EXCESS_WEI = GAS_PRICE_WEI - START_WEI;
  uint256 internal constant TOKEN_WEI_PER_ETH = 3000e18;
  uint256 internal constant UNBOUND_CAP = 1000 ether;
  uint256 internal constant SUBSIDY_OFF_WEI = type(uint256).max;
  uint256 internal constant MEASURED_GAS = 300_000;
  uint256 internal constant SUBSIDY_PER_PROVER_CLAIM = 0.05 ether;

  WithdrawalSubsidyManager internal manager;
  MockV3Aggregator internal priceFeed;

  function setUp() public override {
    super.setUp();
    priceFeed = new MockV3Aggregator(8, 3000e8);
    manager = new WithdrawalSubsidyManager(OWNER, address(portal), EXECUTOR, AggregatorV3Interface(address(priceFeed)));
    underlying.mint(address(manager), 1_000_000 ether);
  }

  function test_GivenConstructed_ThenImmutablesAreBound() external view {
    assertEq(manager.PORTAL(), address(portal));
    assertEq(manager.EXECUTOR(), EXECUTOR);
    assertEq(address(manager.TOKEN()), address(underlying));
    assertEq(manager.TOKEN_DECIMALS(), 18);
    assertEq(address(manager.PRICE_FEED()), address(priceFeed));
    assertEq(manager.owner(), OWNER);
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new WithdrawalSubsidyManager(address(0), address(portal), EXECUTOR, AggregatorV3Interface(address(priceFeed)));
  }

  function test_GivenFeedWithoutCode_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__FeedWithoutCode.selector);
    new WithdrawalSubsidyManager(OWNER, address(portal), EXECUTOR, AggregatorV3Interface(address(0xFEED)));
  }

  function test_GivenNonOwner_WhenSetPricing_ThenReverts() external {
    WithdrawalSubsidyManager.Pricing memory pricing;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    manager.setPricing(pricing);
  }

  function test_GivenOwner_WhenSetPricing_ThenRoundTrips() external {
    _setPricing(2 gwei, 3 gwei, 60 ether, 90 ether, 75 ether);

    assertEq(manager.$withdrawalSubsidyStartPriceWei(), 2 gwei);
    assertEq(manager.$refundSubsidyStartPriceWei(), 3 gwei);
    assertEq(manager.$maxSubsidyPerWithdrawal(), 60 ether);
    assertEq(manager.$maxSubsidyPerRefund(), 90 ether);
    assertEq(manager.$subsidyPerProverClaim(), 75 ether);
  }

  function test_GivenWithdrawalContext_WhenQuoted_ThenAllGasTermsArePriced() external {
    _setWithdrawalPricing(START_WEI, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);
    IWithdrawalSubsidyManager.Context memory context = _context(IWithdrawalSubsidyManager.Operation.Withdrawal, 17);

    assertEq(manager.withdrawalSubsidy(context), _priced(_modeledWithdrawalGas(17)));
  }

  function test_GivenRefundContext_WhenQuoted_ThenRefundPricingIsUsed() external {
    _setRefundPricing(START_WEI, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);
    IWithdrawalSubsidyManager.Context memory context = _context(IWithdrawalSubsidyManager.Operation.Refund, 17);

    assertEq(manager.withdrawalSubsidy(context), _priced(_modeledRefundGas(17)));
  }

  function test_GivenGasPriceAtKickIn_WhenQuoted_ThenZero() external {
    _setWithdrawalPricing(START_WEI, UNBOUND_CAP);
    _setGasPrice(START_WEI);
    assertEq(manager.withdrawalSubsidy(_context(IWithdrawalSubsidyManager.Operation.Withdrawal, 0)), 0);
  }

  function test_GivenQuoteAboveCap_WhenQuoted_ThenCapBinds() external {
    _setWithdrawalPricing(START_WEI, 1 ether);
    _setGasPrice(50 gwei);
    assertEq(manager.withdrawalSubsidy(_context(IWithdrawalSubsidyManager.Operation.Withdrawal, 0)), 1 ether);
  }

  function test_GivenInsufficientBudget_WhenQuoted_ThenBudgetBinds() external {
    _setWithdrawalPricing(START_WEI, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 reserve = 1 ether;
    deal(address(underlying), address(manager), reserve);
    assertEq(manager.withdrawalSubsidy(_context(IWithdrawalSubsidyManager.Operation.Withdrawal, 0)), reserve);
  }

  function test_GivenPriorityAboveCap_WhenQuoted_ThenPriorityCapBinds() external {
    _setWithdrawalPricing(START_WEI, UNBOUND_CAP);
    vm.fee(START_WEI + 1 gwei);
    vm.txGasPrice(START_WEI + 6 gwei);
    uint256 excess = 1 gwei + manager.MAX_PRIORITY_FEE_WEI();
    uint256 expected = _modeledWithdrawalGas(0) * excess * TOKEN_WEI_PER_ETH / 1e18;

    assertEq(manager.withdrawalSubsidy(_context(IWithdrawalSubsidyManager.Operation.Withdrawal, 0)), expected);
  }

  function test_GivenBadFeed_WhenQuoted_ThenZero() external {
    _setWithdrawalPricing(START_WEI, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);
    priceFeed.setAnswer(-1);
    assertEq(manager.withdrawalSubsidy(_context(IWithdrawalSubsidyManager.Operation.Withdrawal, 0)), 0);
  }

  function test_GivenStaleFeed_WhenQuoted_ThenZero() external {
    _setWithdrawalPricing(START_WEI, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - 1 hours - 1);
    assertEq(manager.withdrawalSubsidy(_context(IWithdrawalSubsidyManager.Operation.Withdrawal, 0)), 0);
  }

  function test_GivenNonExecutor_WhenClaimed_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__UnauthorizedExecutor.selector);
    manager.claimWithdrawalSubsidy(_context(IWithdrawalSubsidyManager.Operation.Withdrawal, 0));
  }

  function test_GivenExecutor_WhenClaimed_ThenTransfersExactQuote() external {
    _setWithdrawalPricing(START_WEI, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);
    IWithdrawalSubsidyManager.Context memory context = _context(IWithdrawalSubsidyManager.Operation.Withdrawal, 17);
    uint256 expected = manager.withdrawalSubsidy(context);

    vm.prank(EXECUTOR);
    uint256 subsidy = manager.claimWithdrawalSubsidy(context);

    assertEq(subsidy, expected);
    assertEq(underlying.balanceOf(EXECUTOR), expected);
  }

  function test_GivenProverBatch_WhenQuoted_ThenExistingViewRemains() external {
    _setPricing(SUBSIDY_OFF_WEI, SUBSIDY_OFF_WEI, 0, 0, SUBSIDY_PER_PROVER_CLAIM);
    assertEq(manager.batchProverSubsidy(3), 3 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenOwner_WhenDefunded_ThenReserveIsReturned() external {
    uint256 reserve = underlying.balanceOf(address(manager));
    uint256 ownerBefore = underlying.balanceOf(OWNER);

    vm.prank(OWNER);
    manager.defund();

    assertEq(underlying.balanceOf(address(manager)), 0);
    assertEq(underlying.balanceOf(OWNER), ownerBefore + reserve);
  }

  function _context(IWithdrawalSubsidyManager.Operation _operation, uint256 _pathLength)
    internal
    pure
    returns (IWithdrawalSubsidyManager.Context memory context)
  {
    context.operation = _operation;
    context.pathLength = _pathLength;
    context.measuredGasUsed = MEASURED_GAS;
  }

  function _priced(uint256 _gas) internal pure returns (uint256) {
    return _gas * EXCESS_WEI * TOKEN_WEI_PER_ETH / 1e18;
  }

  function _modeledWithdrawalGas(uint256 _pathLength) internal view returns (uint256) {
    return MEASURED_GAS + manager.TX_OVERHEAD_GAS() + manager.WITHDRAWAL_OP_BASE_GAS() + manager.PER_PATH_STEP_GAS()
      * _pathLength;
  }

  function _modeledRefundGas(uint256 _pathLength) internal view returns (uint256) {
    return
      MEASURED_GAS + manager.TX_OVERHEAD_GAS() + manager.REFUND_OP_BASE_GAS() + manager.PER_PATH_STEP_GAS()
        * _pathLength;
  }

  function _setWithdrawalPricing(uint256 _start, uint256 _cap) internal {
    _setPricing(_start, SUBSIDY_OFF_WEI, _cap, 0, 0);
  }

  function _setRefundPricing(uint256 _start, uint256 _cap) internal {
    _setPricing(SUBSIDY_OFF_WEI, _start, 0, _cap, 0);
  }

  function _setPricing(
    uint256 _withdrawalStart,
    uint256 _refundStart,
    uint256 _withdrawalCap,
    uint256 _refundCap,
    uint256 _proverSubsidy
  ) internal {
    vm.prank(OWNER);
    manager.setPricing(
      WithdrawalSubsidyManager.Pricing({
        withdrawalSubsidyStartPriceWei: _withdrawalStart,
        refundSubsidyStartPriceWei: _refundStart,
        maxSubsidyPerWithdrawal: _withdrawalCap,
        maxSubsidyPerRefund: _refundCap,
        subsidyPerProverClaim: _proverSubsidy
      })
    );
  }

  function _setGasPrice(uint256 _gasPrice) internal {
    vm.fee(_gasPrice);
    vm.txGasPrice(_gasPrice);
  }
}
