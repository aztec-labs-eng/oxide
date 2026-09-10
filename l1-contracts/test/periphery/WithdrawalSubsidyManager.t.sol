// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

contract WithdrawalSubsidyManagerTest is OxidePortalBase {
  WithdrawalSubsidyManager internal fm;
  MockV3Aggregator internal priceFeed;

  uint256 internal constant START_WEI = 2 gwei;
  uint256 internal constant GAS_PRICE_WEI = 10 gwei;
  uint256 internal constant EXCESS_WEI = GAS_PRICE_WEI - START_WEI;

  uint256 internal constant TOKEN_WEI_PER_ETH = 3000e18;

  uint256 internal constant UNBOUND_CAP = 1000 ether;
  uint256 internal constant SUBSIDY_OFF_WEI = type(uint256).max;

  uint256 internal constant MEASURED_GAS = 300_000;

  uint256 internal constant SUBSIDY_PER_PROVER_CLAIM = 0.05 ether;

  function setUp() public virtual override {
    super.setUp();
    priceFeed = new MockV3Aggregator(8, 3000e8);
    fm = new WithdrawalSubsidyManager(
      OWNER, address(portal), address(plainWithdrawalExecutor), AggregatorV3Interface(address(priceFeed))
    );
    underlying.mint(address(fm), 1_000_000 ether);
  }

  function test_GivenConstructed_ThenImmutablesDerivedFromPortal() external view {
    assertEq(fm.PORTAL(), address(portal));
    assertEq(fm.EXECUTOR(), address(plainWithdrawalExecutor));
    assertEq(address(fm.TOKEN()), address(underlying));
    assertEq(fm.TOKEN_DECIMALS(), 18);
    assertEq(address(fm.PRICE_FEED()), address(priceFeed));
    assertEq(fm.owner(), OWNER);
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new WithdrawalSubsidyManager(
      address(0), address(portal), address(plainWithdrawalExecutor), AggregatorV3Interface(address(priceFeed))
    );
  }

  function test_GivenFeedWithoutCode_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__FeedWithoutCode.selector);
    new WithdrawalSubsidyManager(
      OWNER, address(portal), address(plainWithdrawalExecutor), AggregatorV3Interface(address(0xFEED))
    );
  }

  function test_GivenExecutorForAnotherAsset_WhenConstructed_ThenReverts() external {
    TestERC20 otherAsset = new TestERC20("Other", "OTH", address(this));
    PlainWithdrawalExecutor executor = new PlainWithdrawalExecutor(address(portal), IERC20(address(otherAsset)));
    vm.expectRevert(Errors.WithdrawalSubsidyManager__WrongExecutorAsset.selector);
    new WithdrawalSubsidyManager(OWNER, address(portal), address(executor), AggregatorV3Interface(address(priceFeed)));
  }

  function test_GivenNonOwner_WhenSetPricing_ThenReverts() external {
    WithdrawalSubsidyManager.Pricing memory p;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setPricing(p);
  }

  function test_GivenOwner_WhenSetPricing_ThenRoundTrips() external {
    WithdrawalSubsidyManager.Pricing memory p = WithdrawalSubsidyManager.Pricing({
      withdrawalSubsidyStartPriceWei: 2 gwei,
      refundSubsidyStartPriceWei: 3 gwei,
      maxSubsidyPerWithdrawal: 60 ether,
      maxSubsidyPerRefund: 90 ether,
      subsidyPerProverClaim: 75 ether
    });
    vm.prank(OWNER);
    fm.setPricing(p);

    assertEq(fm.$withdrawalSubsidyStartPriceWei(), 2 gwei);
    assertEq(fm.$refundSubsidyStartPriceWei(), 3 gwei);
    assertEq(fm.$maxSubsidyPerWithdrawal(), 60 ether);
    assertEq(fm.$maxSubsidyPerRefund(), 90 ether);
    assertEq(fm.$subsidyPerProverClaim(), 75 ether);
  }

  function test_GivenNonOwner_WhenDefund_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.defund();
  }

  function test_GivenOwner_WhenDefund_ThenSweepsFullBalanceToOwner() external {
    uint256 reserve = underlying.balanceOf(address(fm));
    assertGt(reserve, 0, "manager should start funded");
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

  function test_GivenZeroPricing_ThenQuoteIsZero() external {
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 2, 0, MEASURED_GAS), 0);
  }

  function test_GivenEveryGasTerm_ThenSummedIntoOneQuote() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 2, 2 * 17, MEASURED_GAS), _priced(_modeledGas(2, 2 * 17)));
  }

  function test_GivenTxOverheadGas_ThenChargedOncePerBatch() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 one = fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS);
    uint256 three = fm.batchWithdrawalSubsidy(address(portal), 3, 0, MEASURED_GAS);
    assertEq(three - one, _priced(2 * fm.WITHDRAWAL_OP_BASE_GAS()));
  }

  function test_GivenPerPathStepGas_ThenScalesWithTotalPathLength() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 shallow = fm.batchWithdrawalSubsidy(address(portal), 3, 3, MEASURED_GAS);
    uint256 deep = fm.batchWithdrawalSubsidy(address(portal), 3, 17 + 17 + 3, MEASURED_GAS);
    assertEq(deep - shallow, _priced((17 + 17) * fm.PER_PATH_STEP_GAS()));
  }

  function test_GivenEmptyBatch_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 0, 0, MEASURED_GAS), 0);
  }

  function test_GivenGasPriceBelowKickIn_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(START_WEI - 1);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 2, 0, MEASURED_GAS), 0);
  }

  function test_GivenGasPriceAtKickIn_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(START_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 2, 0, MEASURED_GAS), 0);
  }

  function test_GivenGasPriceAboveKickIn_ThenPricesOnlyTheExcess() external {
    _setPricing(START_WEI);
    uint256 modeledGas = _modeledGas(1, 0);

    _setGasPrice(START_WEI + 1 gwei);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), modeledGas * 1 gwei * TOKEN_WEI_PER_ETH / 1e18
    );

    _setGasPrice(START_WEI + 2 gwei);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), modeledGas * 2 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenGasCostAboveTheCap_ThenClampedAtTheCap() external {
    uint256 cap = 1 ether;
    _setPricingFull(START_WEI, cap);
    _setGasPrice(50 gwei);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), cap);
  }

  function test_GivenGasCostAboveTheCap_ThenTheClampScalesWithOperationCount() external {
    uint256 cap = 1 ether;
    _setPricingFull(START_WEI, cap);
    _setGasPrice(50 gwei);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 3, 0, MEASURED_GAS), 3 * cap);
  }

  function test_GivenGasCostBelowTheCap_ThenPricedAtTheExcess() external {
    _setPricing(START_WEI);
    _setGasPrice(START_WEI + 3 gwei);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS),
      _modeledGas(1, 0) * 3 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenEthPriceDoubles_ThenAnUncappedQuoteDoubles() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 atThreeThousand = fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS);

    priceFeed.setAnswer(6000e8);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), 2 * atThreeThousand);
  }

  function test_GivenEthPriceDoubles_ThenACappedQuoteDoesNotMove() external {
    uint256 cap = 1 ether;
    _setPricingFull(START_WEI, cap);
    _setGasPrice(50 gwei);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), cap);

    priceFeed.setAnswer(6000e8);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), cap);
  }

  function test_GivenZeroCap_ThenZero() external {
    _setPricingFull(START_WEI, 0);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), 0);
  }

  function test_GivenInsufficientBudget_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    deal(address(underlying), address(fm), 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), 0);
  }

  function test_GivenTipUnderThePriorityCap_ThenPricedAtTxGasPrice() external {
    _setPricing(START_WEI);
    uint256 tip = fm.MAX_PRIORITY_FEE_WEI() / 2;
    vm.fee(START_WEI + 1 gwei);
    vm.txGasPrice(START_WEI + 1 gwei + tip);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS),
      _modeledGas(1, 0) * (1 gwei + tip) * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenTipAboveMaxPriorityFee_ThenPricedAtBasefeePlusMaxPriorityFee() external {
    _setPricing(START_WEI);
    vm.fee(START_WEI + 1 gwei);
    vm.txGasPrice(START_WEI + 1 gwei + 5 gwei);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS),
      _modeledGas(1, 0) * (1 gwei + fm.MAX_PRIORITY_FEE_WEI()) * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenZeroFeedPrice_ThenZero() external {
    MockV3Aggregator zeroFeed = new MockV3Aggregator(8, 0);
    WithdrawalSubsidyManager zfm = new WithdrawalSubsidyManager(
      OWNER, address(portal), address(plainWithdrawalExecutor), AggregatorV3Interface(address(zeroFeed))
    );
    underlying.mint(address(zfm), 1_000_000 ether);
    vm.prank(OWNER);
    zfm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        withdrawalSubsidyStartPriceWei: START_WEI,
        refundSubsidyStartPriceWei: SUBSIDY_OFF_WEI,
        maxSubsidyPerWithdrawal: UNBOUND_CAP,
        maxSubsidyPerRefund: 0,
        subsidyPerProverClaim: 0
      })
    );
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(zfm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), 0);
  }

  function test_GivenNegativeFeedPrice_WhenBatchQuoted_ThenZero() external {
    _setPricing(START_WEI);
    priceFeed.setAnswer(-1);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), 0);
  }

  function test_GivenStaleFeed_WhenBatchQuoted_ThenZero() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - (1 hours + 1));
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), 0);
  }

  function test_GivenAFeedDatedAhead_WhenBatchQuoted_ThenZero() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp + 1);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), 0);
  }

  function test_GivenFeedExactlyAtMaxAge_WhenBatchQuoted_ThenPricedAtFeedRate() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - 1 hours);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), _priced(_modeledGas(1, 0)));
  }

  function test_GivenFeedDecimalsPastThePowerOfTen_WhenBatchQuoted_ThenZero() external {
    MockV3Aggregator wideFeed = new MockV3Aggregator(78, 3000e8);
    WithdrawalSubsidyManager wfm = new WithdrawalSubsidyManager(
      OWNER, address(portal), address(plainWithdrawalExecutor), AggregatorV3Interface(address(wideFeed))
    );
    underlying.mint(address(wfm), 1_000_000 ether);
    vm.prank(OWNER);
    wfm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        withdrawalSubsidyStartPriceWei: START_WEI,
        refundSubsidyStartPriceWei: SUBSIDY_OFF_WEI,
        maxSubsidyPerWithdrawal: UNBOUND_CAP,
        maxSubsidyPerRefund: 0,
        subsidyPerProverClaim: 0
      })
    );
    _setGasPrice(GAS_PRICE_WEI);

    assertEq(wfm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), 0);
  }

  function test_GivenFrozenPortal_ThenRefundKickInSelected() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    assertGt(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), 0);

    _freezePortal();
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 1, 0, MEASURED_GAS), 0);
  }

  function test_GivenFrozenPortal_ThenModelsRefundOpBaseGas() external {
    _setRefundPricing(START_WEI, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);
    _freezePortal();
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 2, 2 * 17, MEASURED_GAS), _priced(_modeledGasRefund(2, 2 * 17)));
  }

  function test_GivenFrozenPortal_ThenClampsAtRefundCapPerOperation() external {
    uint256 cap = 1 ether;
    _setRefundPricing(START_WEI, cap);
    _setGasPrice(50 gwei);
    _freezePortal();
    assertEq(fm.batchWithdrawalSubsidy(address(portal), 3, 0, MEASURED_GAS), 3 * cap);
  }

  function test_GivenFrozenPortal_ThenProverClaimPricingDoesNotSwitch() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    uint256 beforeFreeze = fm.batchProverSubsidy(2);

    _freezePortal();
    assertEq(fm.batchProverSubsidy(2), beforeFreeze);
    assertEq(beforeFreeze, 2 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenProverBatch_ThenQuoteIsCountTimesFlatSubsidy() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    assertEq(fm.batchProverSubsidy(3), 3 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenEmptyProverBatch_ThenZero() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    assertEq(fm.batchProverSubsidy(0), 0);
  }

  function test_GivenZeroProverSubsidy_ThenZero() external {
    _setProverPricing(0);
    assertEq(fm.batchProverSubsidy(3), 0);
  }

  function test_GivenInsufficientBudget_WhenProverBatchQuoted_ThenCappedToReserve() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    deal(address(underlying), address(fm), 2 * SUBSIDY_PER_PROVER_CLAIM);
    assertEq(fm.batchProverSubsidy(2), 2 * SUBSIDY_PER_PROVER_CLAIM);
    assertEq(fm.batchProverSubsidy(3), 2 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenAnyGasPrice_ThenProverQuoteDoesNotMove() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    _setGasPrice(1);
    uint256 atCheapGas = fm.batchProverSubsidy(2);
    _setGasPrice(50 gwei);
    assertEq(fm.batchProverSubsidy(2), atCheapGas);
    assertEq(atCheapGas, 2 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenBadFeed_ThenProverQuoteDoesNotMove() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    priceFeed.setAnswer(-1);
    assertEq(fm.batchProverSubsidy(2), 2 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenWrongPortal_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__WrongPortal.selector);
    fm.batchWithdrawalSubsidy(address(0xdead), 1, 0, MEASURED_GAS);
  }

  function test_GivenNonPortalCaller_WhenReleaseCalled_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__UnauthorizedPortal.selector);
    fm.release(IERC20(address(underlying)), 1, address(this));
  }

  function test_GivenWrongToken_WhenReleaseCalled_ThenReverts() external {
    address fakeToken = address(new OxideMock());
    vm.prank(address(portal));
    vm.expectRevert(Errors.WithdrawalSubsidyManager__WrongToken.selector);
    fm.release(IERC20(fakeToken), 1, address(this));
  }

  function test_GivenPortalCallerAndCorrectToken_WhenReleaseCalled_ThenTransfers() external {
    vm.prank(address(portal));
    fm.release(IERC20(address(underlying)), 1 ether, address(this));
    assertEq(underlying.balanceOf(address(this)), 1 ether);
  }

  function test_GivenNonExecutor_WhenWithdrawalSubsidyPaid_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__UnauthorizedExecutor.selector);
    fm.payWithdrawalSubsidy(address(this));
  }

  function test_GivenExecutor_WhenWithdrawalSubsidyPaid_ThenTransfersFixedBaseFeeQuoteToTipRecipient() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 expected = fm.PLAIN_WITHDRAWAL_GAS() * EXCESS_WEI * TOKEN_WEI_PER_ETH / 1e18;
    address tipRecipient = address(0xCAFE);

    vm.prank(address(plainWithdrawalExecutor));
    uint256 subsidy = fm.payWithdrawalSubsidy(tipRecipient);

    assertEq(subsidy, expected);
    assertEq(underlying.balanceOf(tipRecipient), expected);
  }

  function test_GivenFrozenPortal_WhenWithdrawalSubsidyPaid_ThenReturnsZero() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    _freezePortal();

    vm.prank(address(plainWithdrawalExecutor));
    assertEq(fm.payWithdrawalSubsidy(address(0xCAFE)), 0);
  }

  function _priced(uint256 _gas) internal pure returns (uint256) {
    return _gas * EXCESS_WEI * TOKEN_WEI_PER_ETH / 1e18;
  }

  function _modeledGas(uint256 _n, uint256 _totalPathLength) internal view returns (uint256) {
    return
      MEASURED_GAS + fm.TX_OVERHEAD_GAS() + _n * fm.WITHDRAWAL_OP_BASE_GAS() + fm.PER_PATH_STEP_GAS() * _totalPathLength;
  }

  function _modeledGasRefund(uint256 _n, uint256 _totalPathLength) internal view returns (uint256) {
    return
      MEASURED_GAS + fm.TX_OVERHEAD_GAS() + _n * fm.REFUND_OP_BASE_GAS() + fm.PER_PATH_STEP_GAS() * _totalPathLength;
  }

  function _setPricing(uint256 _startPriceWei) internal {
    _setPricingFull(_startPriceWei, UNBOUND_CAP);
  }

  function _setPricingFull(uint256 _processorStart, uint256 _cap) internal {
    _setPricingWithRefund(_processorStart, SUBSIDY_OFF_WEI, _cap, 0, 0);
  }

  function _setRefundPricing(uint256 _refundStart, uint256 _refundCap) internal {
    _setPricingWithRefund(SUBSIDY_OFF_WEI, _refundStart, 0, _refundCap, 0);
  }

  function _setProverPricing(uint256 _subsidyPerProverClaim) internal {
    _setPricingWithRefund(SUBSIDY_OFF_WEI, SUBSIDY_OFF_WEI, 0, 0, _subsidyPerProverClaim);
  }

  function _setPricingWithRefund(
    uint256 _processorStart,
    uint256 _refundStart,
    uint256 _withdrawalCap,
    uint256 _refundCap,
    uint256 _subsidyPerProverClaim
  ) internal {
    vm.prank(OWNER);
    fm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        withdrawalSubsidyStartPriceWei: _processorStart,
        refundSubsidyStartPriceWei: _refundStart,
        maxSubsidyPerWithdrawal: _withdrawalCap,
        maxSubsidyPerRefund: _refundCap,
        subsidyPerProverClaim: _subsidyPerProverClaim
      })
    );
  }

  function _freezePortal() internal {
    vm.mockCall(address(portal), abi.encodeWithSelector(IOxidePortal.$frozen.selector), abi.encode(true));
  }

  function _setGasPrice(uint256 _gasPriceWei) internal {
    vm.fee(_gasPriceWei);
    vm.txGasPrice(_gasPriceWei);
  }
}

contract OxideMock {
  function transfer(address, uint256) external pure returns (bool) {
    return true;
  }
}
