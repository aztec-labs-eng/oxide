// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

contract WithdrawalSubsidyManagerTest is OxidePortalBase {
  WithdrawalSubsidyManager internal fm;
  MockV3Aggregator internal priceFeed;

  /// @dev Gas price at which withdrawal processing starts drawing subsidy.
  uint256 internal constant START_WEI = 2 gwei;
  /// @dev The gas price most tests submit at, and the excess over the kick-in price that it leaves.
  uint256 internal constant GAS_PRICE_WEI = 10 gwei;
  uint256 internal constant EXCESS_WEI = GAS_PRICE_WEI - START_WEI;

  /// @dev The Chainlink stub prices ETH at $3000 (8-decimal feed); with an 18-decimal token that is
  ///      1 ETH == 3000e18 token-wei — the rate the gas-cost math expects.
  uint256 internal constant TOKEN_WEI_PER_ETH = 3000e18;

  /// @dev A cap far above what any test batch reaches, so the excess-over-kick-in term is what binds.
  uint256 internal constant UNBOUND_CAP = 1000 ether;
  /// @dev A kick-in price no gas price can reach, which switches an operation type's subsidy off.
  uint256 internal constant SUBSIDY_OFF_WEI = type(uint256).max;

  /// @dev Execution gas the Pool would hand the manager. Arbitrary: the manager only adds to it.
  uint256 internal constant MEASURED_GAS = 300_000;

  /// @dev The flat token amount most prover-claim tests configure. Arbitrary: the quote only multiplies it.
  uint256 internal constant SUBSIDY_PER_PROVER_CLAIM = 0.05 ether;

  function setUp() public virtual override {
    super.setUp();
    priceFeed = new MockV3Aggregator(8, 3000e8);
    fm = new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(priceFeed)));
    underlying.mint(address(fm), 1_000_000 ether);
  }

  // ─── constructor ───

  function test_GivenConstructed_ThenImmutablesDerivedFromPortal() external view {
    assertEq(fm.PORTAL(), address(portal));
    assertEq(fm.POOL(), address(pool));
    assertEq(address(fm.TOKEN()), address(underlying));
    assertEq(fm.TOKEN_DECIMALS(), 18);
    assertEq(address(fm.PRICE_FEED()), address(priceFeed));
    assertEq(fm.owner(), OWNER);
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new WithdrawalSubsidyManager(address(0), address(portal), AggregatorV3Interface(address(priceFeed)));
  }

  function test_GivenFeedWithoutCode_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__FeedWithoutCode.selector);
    new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(0xFEED)));
  }

  // ─── setPricing ───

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

  // ─── defund ───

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
    fm.defund(); // drains the setUp funding
    uint256 ownerBefore = underlying.balanceOf(OWNER);

    // A second defund on an empty reserve is a harmless no-op, not a revert.
    vm.prank(OWNER);
    fm.defund();

    assertEq(underlying.balanceOf(address(fm)), 0);
    assertEq(underlying.balanceOf(OWNER), ownerBefore);
  }

  // ─── gas composition ───

  function test_GivenZeroPricing_ThenQuoteIsZero() external {
    // Nothing configured: the per-operation cap is zero, so the clamp takes every quote to zero.
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(2), 0, MEASURED_GAS), 0);
  }

  function test_GivenEveryGasTerm_ThenSummedIntoOneQuote() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(2), 2 * 17, MEASURED_GAS),
      _priced(_modeledGas(2, 2 * 17))
    );
  }

  function test_GivenTxOverheadGas_ThenChargedOncePerBatch() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    // The overhead is per transaction: two extra ops (no paths) grow the quote by their base gas alone.
    uint256 one = fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS);
    uint256 three = fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(3), 0, MEASURED_GAS);
    assertEq(three - one, _priced(2 * fm.WITHDRAWAL_OP_BASE_GAS()));
  }

  function test_GivenPerPathStepGas_ThenScalesWithTotalPathLength() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    // Two ops at depth 17 and one at depth 3: the path term follows the sum, not the batch size.
    uint256 shallow = fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(3), 3, MEASURED_GAS);
    uint256 deep = fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(3), 17 + 17 + 3, MEASURED_GAS);
    assertEq(deep - shallow, _priced((17 + 17) * fm.PER_PATH_STEP_GAS()));
  }

  function test_GivenEmptyBatch_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    // No operation finalised: the batch draws nothing, not even the per-transaction overhead.
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(0), 0, MEASURED_GAS), 0);
  }

  // ─── kick-in gas price, per operation type ───

  function test_GivenGasPriceBelowKickIn_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(START_WEI - 1);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(2), 0, MEASURED_GAS), 0);
  }

  function test_GivenGasPriceAtKickIn_ThenZero() external {
    // The fixed tip is meant to carry the batch right up to the kick-in price, so the subsidy opens above it.
    _setPricing(START_WEI);
    _setGasPrice(START_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(2), 0, MEASURED_GAS), 0);
  }

  function test_GivenGasPriceAboveKickIn_ThenPricesOnlyTheExcess() external {
    _setPricing(START_WEI);
    uint256 modeledGas = _modeledGas(1, 0);

    _setGasPrice(START_WEI + 1 gwei);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS),
      modeledGas * 1 gwei * TOKEN_WEI_PER_ETH / 1e18
    );

    // Twice the excess, twice the quote: the kick-in price is subtracted, not the whole gas price reimbursed.
    _setGasPrice(START_WEI + 2 gwei);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS),
      modeledGas * 2 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  // ─── the flat per-operation cap ───

  function test_GivenGasCostAboveTheCap_ThenClampedAtTheCap() external {
    uint256 cap = 1 ether;
    _setPricingFull(START_WEI, cap);
    // At 50 gwei the batch's gas is worth tens of tokens, far past the cap.
    _setGasPrice(50 gwei);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), cap);
  }

  function test_GivenGasCostAboveTheCap_ThenTheClampScalesWithOperationCount() external {
    uint256 cap = 1 ether;
    _setPricingFull(START_WEI, cap);
    _setGasPrice(50 gwei);
    // The cap is per operation, not per batch, so three operations draw three of them.
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(3), 0, MEASURED_GAS), 3 * cap);
  }

  function test_GivenGasCostBelowTheCap_ThenPricedAtTheExcess() external {
    _setPricing(START_WEI);
    _setGasPrice(START_WEI + 3 gwei);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS),
      _modeledGas(1, 0) * 3 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenEthPriceDoubles_ThenAnUncappedQuoteDoubles() external {
    // Gas is bought in ETH and paid out in a USD-pegged token, so the same batch is worth twice as much when
    // ETH is worth twice as much.
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 atThreeThousand = fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS);

    priceFeed.setAnswer(6000e8);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), 2 * atThreeThousand);
  }

  function test_GivenEthPriceDoubles_ThenACappedQuoteDoesNotMove() external {
    // The cap is a flat token amount, so once it binds the payout stops tracking the ETH price at all.
    uint256 cap = 1 ether;
    _setPricingFull(START_WEI, cap);
    _setGasPrice(50 gwei);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), cap);

    priceFeed.setAnswer(6000e8);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), cap);
  }

  function test_GivenZeroCap_ThenZero() external {
    _setPricingFull(START_WEI, 0);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), 0);
  }

  function test_GivenInsufficientBudget_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    // Drain the manager's escrow so it can't cover the quote it would otherwise emit.
    deal(address(underlying), address(fm), 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), 0);
  }

  // ─── gas pricing: basefee + priority / feed ───

  function test_GivenTipUnderThePriorityCap_ThenPricedAtTxGasPrice() external {
    _setPricing(START_WEI);
    // A tip at half the cap: the clamp does not bind and the quote prices at tx.gasprice.
    uint256 tip = fm.MAX_PRIORITY_FEE_WEI() / 2;
    vm.fee(START_WEI + 1 gwei);
    vm.txGasPrice(START_WEI + 1 gwei + tip);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS),
      _modeledGas(1, 0) * (1 gwei + tip) * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenTipAboveMaxPriorityFee_ThenPricedAtBasefeePlusMaxPriorityFee() external {
    _setPricing(START_WEI);
    // A 5 gwei tip is far over the cap, so the quote prices at basefee + cap rather than at tx.gasprice,
    // leaving 1 gwei + cap above the 2 gwei kick-in price.
    vm.fee(START_WEI + 1 gwei);
    vm.txGasPrice(START_WEI + 1 gwei + 5 gwei);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS),
      _modeledGas(1, 0) * (1 gwei + fm.MAX_PRIORITY_FEE_WEI()) * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenZeroFeedPrice_ThenZero() external {
    MockV3Aggregator zeroFeed = new MockV3Aggregator(8, 0);
    WithdrawalSubsidyManager zfm =
      new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(zeroFeed)));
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
    assertEq(zfm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), 0);
  }

  // ─── price-feed validation (GK-840) ───

  function test_GivenNegativeFeedPrice_WhenBatchQuoted_ThenZero() external {
    // Without a rate the token cap cannot be turned into a per-gas ceiling, so the subsidy closes.
    _setPricing(START_WEI);
    priceFeed.setAnswer(-1);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), 0);
  }

  function test_GivenStaleFeed_WhenBatchQuoted_ThenZero() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - (1 hours + 1)); // one second past the max age
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), 0);
  }

  function test_GivenFeedExactlyAtMaxAge_WhenBatchQuoted_ThenPricedAtFeedRate() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - 1 hours); // exactly the max age is still fresh
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), _priced(_modeledGas(1, 0)));
  }

  // ─── refund pricing ───

  function test_GivenRefundBatch_ThenRefundKickInSelected() external {
    // Plain withdrawals are wide open; refunds are switched off. A batch of refunds must be priced by the
    // refund pair, so its quote drops to zero while the withdrawal batch keeps drawing.
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    assertGt(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(1), 0, MEASURED_GAS), 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _refundOps(1), 0, MEASURED_GAS), 0);
  }

  function test_GivenRefundBatch_ThenModelsRefundOpBaseGas() external {
    // Only refunds are open, so a non-zero quote proves the switch; its value proves the per-op term.
    _setRefundPricing(START_WEI, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), _refundOps(2), 2 * 17, MEASURED_GAS),
      _priced(_modeledGasRefund(2, 2 * 17))
    );
  }

  function test_GivenRefundBatch_ThenClampsAtRefundCapPerOperation() external {
    uint256 cap = 1 ether;
    _setRefundPricing(START_WEI, cap);
    // At 50 gwei the batch's gas is worth far more than three caps, so the refund clamp is what binds.
    _setGasPrice(50 gwei);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _refundOps(3), 0, MEASURED_GAS), 3 * cap);
  }

  function test_GivenEveryRefundSelector_ThenAllPricedAsRefunds() external {
    // All three refund entrypoints carry a proof, so each must reach the refund model, not just the one the
    // other cases happen to use.
    _setRefundPricing(START_WEI, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 expected = _priced(_modeledGasRefund(1, 0));

    bytes4[] memory selectors = new bytes4[](1);
    selectors[0] = IOxidePortal.refundFrozenNotes.selector;
    assertEq(fm.batchWithdrawalSubsidy(address(portal), selectors, 0, MEASURED_GAS), expected, "frozen notes");
    selectors[0] = IOxidePortal.refundFrozenDeposit.selector;
    assertEq(fm.batchWithdrawalSubsidy(address(portal), selectors, 0, MEASURED_GAS), expected, "frozen deposit");
    selectors[0] = IOxidePortal.refundUnprocessedDeposit.selector;
    assertEq(fm.batchWithdrawalSubsidy(address(portal), selectors, 0, MEASURED_GAS), expected, "unprocessed deposit");
  }

  function test_GivenUnknownSelector_ThenPricedAsAWithdrawal() external {
    // The cheaper model is the safe default for an operation the manager has no cost for: a Portal that grows a
    // new operation must not be able to draw the refund-sized subsidy before the manager is retuned.
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    bytes4[] memory selectors = new bytes4[](1);
    selectors[0] = bytes4(0xdeadbeef);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), selectors, 0, MEASURED_GAS), _priced(_modeledGas(1, 0)));
  }

  function test_GivenFrozenPortal_ThenWithdrawalsKeepWithdrawalPricing() external {
    // The bug this split fixes: a plain withdrawal that reached the Outbox before the freeze is still a plain
    // withdrawal after it, and must not be modeled as if it carried a proof.
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 beforeFreeze = fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(2), 2 * 17, MEASURED_GAS);

    _freezePortal();
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _withdrawalOps(2), 2 * 17, MEASURED_GAS), beforeFreeze);
    assertEq(beforeFreeze, _priced(_modeledGas(2, 2 * 17)));
  }

  function test_GivenFrozenPortal_ThenProverClaimPricingDoesNotSwitch() external {
    // The flat prover quote never depends on the freeze either.
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    uint256 beforeFreeze = fm.batchProverSubsidy(2);

    _freezePortal();
    assertEq(fm.batchProverSubsidy(2), beforeFreeze);
    assertEq(beforeFreeze, 2 * SUBSIDY_PER_PROVER_CLAIM);
  }

  // ─── mixed batches ───

  function test_GivenMixedBatch_ThenEachTypeModeledByItsOwnBaseGas() external {
    // Both types open at the same kick-in price, which makes the blend that price and leaves the per-operation
    // gas as the only thing the mix changes.
    _setPricingWithRefund(START_WEI, START_WEI, UNBOUND_CAP, UNBOUND_CAP, 0);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 expectedGas =
      MEASURED_GAS + fm.TX_OVERHEAD_GAS() + 2 * fm.WITHDRAWAL_OP_BASE_GAS() + 1 * fm.REFUND_OP_BASE_GAS()
      + fm.PER_PATH_STEP_GAS() * 17;
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _mixedOps(2, 1), 17, MEASURED_GAS), _priced(expectedGas));
  }

  function test_GivenMixedBatch_ThenCapIsTheSumOfBothPerTypeCaps() external {
    uint256 withdrawalCap = 1 ether;
    uint256 refundCap = 4 ether;
    _setPricingWithRefund(START_WEI, START_WEI, withdrawalCap, refundCap, 0);
    // At 50 gwei the modeled gas is worth far more than either cap, so the clamp is what binds.
    _setGasPrice(50 gwei);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), _mixedOps(3, 2), 0, MEASURED_GAS), 3 * withdrawalCap + 2 * refundCap
    );
  }

  function test_GivenMixedBatch_ThenKickInBlendsByModeledGas() external {
    // A refund models 110k gas against a withdrawal's 6k, so in a one-of-each batch the refund carries
    // 110/116 of the blend.
    uint256 refundStart = 1 gwei;
    uint256 withdrawalStart = 7 gwei;
    _setPricingWithRefund(withdrawalStart, refundStart, UNBOUND_CAP, UNBOUND_CAP, 0);
    _setGasPrice(GAS_PRICE_WEI);

    uint256 withdrawalGas = fm.WITHDRAWAL_OP_BASE_GAS();
    uint256 refundGas = fm.REFUND_OP_BASE_GAS();
    uint256 blended = Math.ceilDiv(withdrawalGas * withdrawalStart + refundGas * refundStart, withdrawalGas + refundGas);
    assertLt(blended, withdrawalStart, "the blend must sit below the withdrawal price it is pulled down from");
    assertGt(blended, refundStart, "the blend must sit above the refund price it is pulled up from");
    uint256 modeledGas = MEASURED_GAS + fm.TX_OVERHEAD_GAS() + withdrawalGas + refundGas;

    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), _mixedOps(1, 1), 0, MEASURED_GAS),
      modeledGas * (GAS_PRICE_WEI - blended) * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenMixedBatch_ThenBlendReducesToThePureCaseWhenBothPricesMatch() external {
    // With one kick-in price the blend must be that price exactly, whatever the mix — no rounding drift.
    _setPricingWithRefund(START_WEI, START_WEI, UNBOUND_CAP, UNBOUND_CAP, 0);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 expectedGas =
      MEASURED_GAS + fm.TX_OVERHEAD_GAS() + 5 * fm.WITHDRAWAL_OP_BASE_GAS() + 3 * fm.REFUND_OP_BASE_GAS();
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _mixedOps(5, 3), 0, MEASURED_GAS), _priced(expectedGas));
  }

  function test_GivenMixedBatchWithOneTypeSwitchedOff_ThenZeroWithoutOverflow() external {
    // A kick-in price of `type(uint256).max` switches a type off. The blend must survive it rather than
    // overflowing, and the unreachable price must take the whole batch to zero.
    _setPricingWithRefund(START_WEI, SUBSIDY_OFF_WEI, UNBOUND_CAP, UNBOUND_CAP, 0);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), _mixedOps(1, 1), 0, MEASURED_GAS), 0);
  }

  // ─── prover claims: flat per-claim subsidy ───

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
    // The reserve covers two claims but not three: the quote is capped to what the reserve holds.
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

  // ─── portal/pool guards ───

  function test_GivenWrongPortal_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__WrongPortal.selector);
    fm.batchWithdrawalSubsidy(address(0xdead), _withdrawalOps(1), 0, MEASURED_GAS);
  }

  function test_GivenNonPoolCaller_WhenReleaseCalled_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__UnauthorizedPool.selector);
    fm.release(IERC20(address(underlying)), 1, address(this));
  }

  function test_GivenWrongToken_WhenReleaseCalled_ThenReverts() external {
    address fakeToken = address(new OxideMock());
    vm.prank(address(pool));
    vm.expectRevert(Errors.WithdrawalSubsidyManager__WrongToken.selector);
    fm.release(IERC20(fakeToken), 1, address(this));
  }

  function test_GivenPoolCallerAndCorrectToken_WhenReleaseCalled_ThenTransfers() external {
    vm.prank(address(pool));
    fm.release(IERC20(address(underlying)), 1 ether, address(this));
    assertEq(underlying.balanceOf(address(this)), 1 ether);
  }

  // ─── helpers ───

  /// @dev Token value of `_gas` units of subsidy at the standard excess over the kick-in price.
  function _priced(uint256 _gas) internal pure returns (uint256) {
    return _gas * EXCESS_WEI * TOKEN_WEI_PER_ETH / 1e18;
  }

  /// @dev The total gas the manager models for a withdrawal batch: the measured gas plus the constants it adds
  ///      on top.
  function _modeledGas(uint256 _n, uint256 _totalPathLength) internal view returns (uint256) {
    return
      MEASURED_GAS + fm.TX_OVERHEAD_GAS() + _n * fm.WITHDRAWAL_OP_BASE_GAS() + fm.PER_PATH_STEP_GAS() * _totalPathLength;
  }

  /// @dev Post-freeze counterpart of `_modeledGas`: the per-op term is the refund-sized one.
  function _modeledGasRefund(uint256 _n, uint256 _totalPathLength) internal view returns (uint256) {
    return
      MEASURED_GAS + fm.TX_OVERHEAD_GAS() + _n * fm.REFUND_OP_BASE_GAS() + fm.PER_PATH_STEP_GAS() * _totalPathLength;
  }

  /// @dev Open withdrawals at `_startPriceWei` and leave prover claims and refunds switched off.
  function _setPricing(uint256 _startPriceWei) internal {
    _setPricingFull(_startPriceWei, UNBOUND_CAP);
  }

  /// @dev Open withdrawals at `_processorStart` with the cap `_cap`; prover claims and refunds stay off.
  function _setPricingFull(uint256 _processorStart, uint256 _cap) internal {
    _setPricingWithRefund(_processorStart, SUBSIDY_OFF_WEI, _cap, 0, 0);
  }

  /// @dev Open refunds at `_refundStart` and leave withdrawals and prover claims switched off.
  function _setRefundPricing(uint256 _refundStart, uint256 _refundCap) internal {
    _setPricingWithRefund(SUBSIDY_OFF_WEI, _refundStart, 0, _refundCap, 0);
  }

  /// @dev Set the flat prover subsidy and leave withdrawals and refunds switched off.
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

  /// @dev A batch of `_n` plain withdrawals, as the Pool would report it.
  function _withdrawalOps(uint256 _n) internal pure returns (bytes4[] memory selectors) {
    return _mixedOps(_n, 0);
  }

  /// @dev A batch of `_n` refunds. All three refund entrypoints price the same, so one stands for the set.
  function _refundOps(uint256 _n) internal pure returns (bytes4[] memory selectors) {
    return _mixedOps(0, _n);
  }

  function _mixedOps(uint256 _numWithdrawals, uint256 _numRefunds) internal pure returns (bytes4[] memory selectors) {
    selectors = new bytes4[](_numWithdrawals + _numRefunds);
    for (uint256 i = 0; i < _numWithdrawals; i++) {
      selectors[i] = IOxidePortal.withdraw.selector;
    }
    for (uint256 i = 0; i < _numRefunds; i++) {
      selectors[_numWithdrawals + i] = IOxidePortal.refundFrozenNotes.selector;
    }
  }

  /// @dev Really freeze the portal, which the quote must now be indifferent to. Mocking the flag would prove
  ///      nothing here: the manager no longer reads it.
  function _freezePortal() internal {
    _initialize();
    _freezeAsOwner();
    assertTrue(portal.$frozen(), "portal should be frozen");
  }

  /// @dev Pin the effective gas price as basefee with no tip: the quote's priority-fee clamp never moves a
  ///      price set this way, so tests state their gas price in one number.
  function _setGasPrice(uint256 _gasPriceWei) internal {
    vm.fee(_gasPriceWei);
    vm.txGasPrice(_gasPriceWei);
  }
}

/// @dev Trivial contract used as a "wrong token" address in the release test.
contract OxideMock {
  function transfer(address, uint256) external pure returns (bool) {
    return true;
  }
}
