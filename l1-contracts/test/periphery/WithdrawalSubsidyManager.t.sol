// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

contract WithdrawalSubsidyManagerTest is OxidePortalBase {
  WithdrawalSubsidyManager internal fm;
  MockV3Aggregator internal priceFeed;

  bytes4 internal constant SELECTOR_A = 0x11111111;
  bytes4 internal constant SELECTOR_B = 0x22222222;
  /// @dev Reward recipient with a warm token balance. The static model no longer prices recipient balances,
  ///      so this is only a plausible non-zero address to pass through.
  address internal constant REWARD_RECIPIENT = address(0x9E);

  /// @dev A "reasonable" gas-price ceiling of 10 gwei/gas.
  uint256 internal constant CEILING_WEI = 10 gwei;
  /// @dev The Chainlink stub prices ETH at $3000 (8-decimal feed); with an 18-decimal token that is
  ///      1 ETH == 3000e18 token-wei — the value `getPricing` derives and the gas-cost math expects.
  uint256 internal constant TOKEN_WEI_PER_ETH = 3000e18;

  function setUp() public virtual override {
    super.setUp();
    priceFeed = new MockV3Aggregator(8, 3000e8);
    fm = new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(priceFeed)));
    _setScalars(CEILING_WEI, CEILING_WEI);
    underlying.mint(address(fm), 1_000_000 ether);
    underlying.mint(REWARD_RECIPIENT, 1 ether);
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

  // ─── setters ───

  function test_GivenNonOwner_WhenSetGasModels_ThenReverts() external {
    WithdrawalSubsidyManager.GasModels memory m;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setGasModels(m);
  }

  function test_GivenNonOwner_WhenSetPricing_ThenReverts() external {
    WithdrawalSubsidyManager.Pricing memory p;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setPricing(p);
  }

  function test_GivenOwner_WhenSetGasModels_ThenStores() external {
    WithdrawalSubsidyManager.SelectorGasModel[] memory proc = new WithdrawalSubsidyManager.SelectorGasModel[](1);
    proc[0] = WithdrawalSubsidyManager.SelectorGasModel(SELECTOR_A, 100_000);
    WithdrawalSubsidyManager.SelectorGasModel[] memory prov = new WithdrawalSubsidyManager.SelectorGasModel[](1);
    prov[0] = WithdrawalSubsidyManager.SelectorGasModel(SELECTOR_B, 50_000);
    vm.prank(OWNER);
    fm.setGasModels(
      WithdrawalSubsidyManager.GasModels({gasModel: _model(47_000, 7000, 31_000, 5000), processor: proc, prover: prov})
    );

    assertEq(fm.$processorOpGas(SELECTOR_A), 100_000);
    assertEq(fm.$proverOpGas(SELECTOR_B), 50_000);

    WithdrawalSubsidyManager.GasModel memory m = fm.getGasModel();
    assertEq(m.processor.batchBaseGas, 47_000);
    assertEq(m.processor.perItemGas, 7000);
    assertEq(m.prover.batchBaseGas, 31_000);
    assertEq(m.prover.perItemGas, 5000);
  }

  function test_GivenOwner_WhenSetPricing_ThenStores() external {
    WithdrawalSubsidyManager.SelectorConfig[] memory proc = new WithdrawalSubsidyManager.SelectorConfig[](1);
    proc[0] = WithdrawalSubsidyManager.SelectorConfig(SELECTOR_A, _opCfg(5 ether, 1 ether));
    WithdrawalSubsidyManager.SelectorConfig[] memory prov = new WithdrawalSubsidyManager.SelectorConfig[](1);
    prov[0] = WithdrawalSubsidyManager.SelectorConfig(SELECTOR_B, _opCfg(3 ether, 2 ether));
    vm.prank(OWNER);
    fm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        gasPriceCeilingWei: 12 gwei, maxPriorityFeeWei: 3 gwei, processor: proc, prover: prov
      })
    );

    WithdrawalSubsidyManager.PricingScalars memory p = fm.getPricing();
    assertEq(p.gasPriceCeilingWei, 12 gwei);
    assertEq(p.maxPriorityFeeWei, 3 gwei);
    // tokenWeiPerEth is not governance-set; it is the live feed rate ($3000, 8dp → 3000e18).
    assertEq(p.tokenWeiPerEth, TOKEN_WEI_PER_ETH);
    (uint256 pProfit, uint256 pMax, uint256 pMinTip) = fm.$processorConfig(SELECTOR_A);
    assertEq(pProfit, 5 ether);
    assertEq(pMax, 1 ether);
    assertEq(pMinTip, 5 ether);
    (uint256 vProfit, uint256 vMax, uint256 vMinTip) = fm.$proverConfig(SELECTOR_B);
    assertEq(vProfit, 3 ether);
    assertEq(vMax, 2 ether);
    assertEq(vMinTip, 3 ether);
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

  // ─── per-op hooks always return zero ───

  function test_PerOpProcessorSubsidyAlwaysZero() external {
    _setProcessor(SELECTOR_A, 100_000, 5 ether, 10 ether);
    vm.txGasPrice(CEILING_WEI);
    assertEq(fm.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 0), 0), 0);
  }

  function test_PerOpProverSubsidyAlwaysZero() external {
    _setProver(SELECTOR_A, 100_000, 5 ether, 10 ether);
    vm.txGasPrice(CEILING_WEI);
    assertEq(fm.proverSubsidy(address(portal), _ctx(SELECTOR_A, 0), 0), 0);
  }

  // ─── batch quoting: static gas breakdown ───

  function test_GivenZeroConfig_WhenBatchWithdrawalQueried_ThenZero() external view {
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  function test_GivenPerOpGas_WhenBatchWithdrawalQueried_ThenPricesGas() external {
    // 100k per op * 2 ops = 200k gas.
    _setProcessor(SELECTOR_A, 100_000, 0, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = _ctxs(SELECTOR_A, 2);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), _priced(200_000));
  }

  function test_GivenBatchBaseGas_WhenBatchWithdrawalQueried_ThenAddsBatchOverhead() external {
    _setModel(_model(47_000, 0, 0, 0));
    _setProcessor(SELECTOR_A, 100_000, 0, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = _ctxs(SELECTOR_A, 2);
    // 47k batch base + 2 * 100k per-op = 247k
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), _priced(247_000));
  }

  function test_GivenPerItemGas_WhenBatchWithdrawalQueried_ThenChargedPerOp() external {
    _setModel(_model(0, 7000, 0, 0));
    _setProcessor(SELECTOR_A, 100_000, 0, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = _ctxs(SELECTOR_A, 2);
    // 2 * (100k op + 7k per-item) = 214k
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), _priced(214_000));
  }

  function test_GivenWithdrawalBatch_ThenStrictAndAllowingSkipPriceIdentically() external {
    // The static model has a single processor rail, so both entrypoints quote the same gas.
    _setModel(_model(47_000, 7000, 0, 0));
    _setProcessor(SELECTOR_A, 100_000, 0, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = _ctxs(SELECTOR_A, 1);
    uint256 expected = _priced(47_000 + 100_000 + 7000);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), expected);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, true, REWARD_RECIPIENT), expected);
  }

  function test_GivenProverBatch_ThenUsesProverRail() external {
    _setModel(_model(0, 0, 31_000, 5000));
    _setProver(SELECTOR_A, 50_000, 0, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = _ctxs(SELECTOR_A, 2);
    // 31k base + 2 * (50k op + 5k per-item) = 141k
    assertEq(fm.batchProverSubsidy(address(portal), ctxs, REWARD_RECIPIENT), _priced(141_000));
  }

  function test_GivenPerSelectorGas_WhenBatchWithdrawalQueried_ThenChargesEachSelectorsOpGas() external {
    _setProcessor(SELECTOR_A, 100_000, 0, 1000 ether);
    _setProcessor(SELECTOR_B, 40_000, 0, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 0);
    ctxs[1] = _ctx(SELECTOR_B, 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), _priced(140_000));
  }

  // ─── fixed profit + total-tip credit ───

  function test_GivenTipAtFixedProfit_ThenSubsidyIsGasOnly() external {
    // 2 ops, 0.5 ether profit each, each tipped exactly the target: profit and tips cancel, gas remains.
    _setProcessor(SELECTOR_A, 100_000, 0.5 ether, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 0.5 ether);
    ctxs[1] = _ctx(SELECTOR_A, 0.5 ether);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), _priced(200_000));
  }

  function test_GivenTipBelowFixedProfit_ThenOpExcluded() external {
    // The under-tipped op contributes nothing: no profit, no gas share, no tip credit.
    _setProcessor(SELECTOR_A, 100_000, 0.5 ether, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 0.5 ether);
    ctxs[1] = _ctx(SELECTOR_A, 0.5 ether - 1);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), _priced(100_000));
  }

  function test_GivenAllTipsBelowFixedProfit_ThenZero() external {
    _setProcessor(SELECTOR_A, 100_000, 0.5 ether, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = _ctxs(SELECTOR_A, 2);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  function test_GivenZeroMinTip_ThenTiplessOpQuotedWithProfit() external {
    // Floor lowered below the profit target (drain/freeze mode): the tipless op is included and the
    // profit slice is budget-funded again.
    _setProcessorCfg(
      SELECTOR_A,
      100_000,
      WithdrawalSubsidyManager.OperationConfig({
        fixedProfitToken: 0.5 ether, maxSubsidyToken: 1000 ether, minTipToken: 0
      })
    );
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = _ctxs(SELECTOR_A, 1);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0.5 ether + _priced(100_000));
  }

  function test_GivenMinTipAboveFixedProfit_ThenTipBetweenExcluded() external {
    _setProcessorCfg(
      SELECTOR_A,
      100_000,
      WithdrawalSubsidyManager.OperationConfig({
        fixedProfitToken: 0.5 ether, maxSubsidyToken: 1000 ether, minTipToken: 1 ether
      })
    );
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0.7 ether);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  // ─── per-op netting ───

  function test_GivenOvertippedOp_ThenOtherOpsSubsidyUnaffected() external {
    // The overtipped op quotes zero; its excess never offsets the floor-tipped op's requirement.
    _setProcessor(SELECTOR_A, 100_000, 0.5 ether, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 10 ether);
    ctxs[1] = _ctx(SELECTOR_A, 0.5 ether);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), _priced(100_000));
  }

  function test_GivenOvertippedOp_ThenAbsorbsOwnBaseShareOnly() external {
    // Base 40k split 20k each: the overtip pays op0's share; op1's share stays subsidized.
    _setModel(_model(40_000, 0, 0, 0));
    _setProcessor(SELECTOR_A, 100_000, 0, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 10 ether);
    ctxs[1] = _ctx(SELECTOR_A, 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), _priced(120_000));
  }

  function test_GivenExcludedOp_ThenStillCountsInBaseShareSplit() external {
    // The under-tipped op is excluded but still splits the 40k base; its 20k share goes unsubsidized.
    _setModel(_model(40_000, 0, 0, 0));
    _setProcessor(SELECTOR_A, 100_000, 0.5 ether, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 0.5 ether);
    ctxs[1] = _ctx(SELECTOR_A, 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), _priced(120_000));
  }

  function test_GivenOddBaseSplit_ThenShareFlooredPerOp() external {
    _setModel(_model(47_000, 0, 0, 0));
    _setProcessor(SELECTOR_A, 0, 0, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = _ctxs(SELECTOR_A, 3);
    // 47_000 / 3 = 15_666 per op; the 2-unit remainder is dropped.
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 3 * _priced(15_666));
  }

  function test_GivenEmptyBatch_ThenZero() external {
    _setModel(_model(47_000, 0, 0, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  function test_GivenTotalTipCoversRequired_ThenSubsidyIsZero() external {
    _setProcessor(SELECTOR_A, 100_000, 0.5 ether, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 10 ether);
    // Required = 0.5 + 3 ether gas cost = 3.5. Total tip 10 exceeds it.
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  function test_GivenTotalTipPartiallyCovers_ThenSubsidyIsRemainder() external {
    _setProcessor(SELECTOR_A, 100_000, 0.5 ether, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0.6 ether);
    uint256 required = 0.5 ether + _priced(100_000);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), required - 0.6 ether);
  }

  // ─── caps + budget ───

  function test_GivenSummedRequiredExceedsSummedMax_ThenCappedAtSummedMax() external {
    // Per-op max 0.1 ether binds each op's quote; gas (100k → 3 ether per op) exceeds it.
    _setProcessor(SELECTOR_A, 100_000, 100 ether, 0.1 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 100 ether);
    ctxs[1] = _ctx(SELECTOR_A, 100 ether);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0.2 ether);
  }

  function test_GivenZeroMaxSubsidy_ThenBatchSubsidyIsZero() external {
    _setProcessor(SELECTOR_A, 100_000, 1 ether, 0);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 1 ether);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  function test_GivenInsufficientBudget_ThenZero() external {
    _setProcessor(SELECTOR_A, 100_000, 1 ether, 10 ether);
    vm.txGasPrice(CEILING_WEI);
    // Drain the manager's escrow so it can't cover the quote it would otherwise emit.
    deal(address(underlying), address(fm), 0);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 1 ether);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  // ─── gas pricing: ceiling / basefee+priority / feed ───

  function test_GivenTxGasPriceBelowCeiling_ThenPricedAtTxGasPrice() external {
    _setProcessor(SELECTOR_A, 100_000, 0, 1000 ether);
    vm.txGasPrice(1 gwei);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      100_000 * 1 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenTxGasPriceAboveCeiling_ThenClampedAtCeiling() external {
    _setProcessor(SELECTOR_A, 100_000, 0, 1000 ether);
    vm.txGasPrice(1000 gwei);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), _priced(100_000));
  }

  function test_GivenTipAboveMaxPriorityFee_ThenPricedAtBasefeePlusMaxPriorityFee() external {
    _setProcessor(SELECTOR_A, 100_000, 0, 1000 ether);
    _setScalars(CEILING_WEI, 2 gwei);
    vm.fee(3 gwei); // block.basefee
    vm.txGasPrice(8 gwei); // tip 5 gwei > maxPriorityFee 2 gwei, effective price still under the 10 gwei ceiling
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0);
    // Basefee is reimbursed in full plus the capped tip: effective price is 3 + 2 = 5 gwei, not tx.gasprice.
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      100_000 * 5 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenZeroCeiling_ThenGasCostClampsToZero() external {
    // Zero ceiling clamps the effective gas price to zero; the tip already funds the profit, so nothing
    // remains to subsidize.
    _setProcessor(SELECTOR_A, 100_000, 1 ether, 1000 ether);
    _setScalars(0, CEILING_WEI);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 1 ether);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  function test_GivenZeroFeedPrice_ThenGasCostClampsToZero() external {
    // A zero ETH/USD feed price makes the token gas cost zero; the tip already funds the profit.
    MockV3Aggregator zeroFeed = new MockV3Aggregator(8, 0);
    WithdrawalSubsidyManager zfm =
      new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(zeroFeed)));
    underlying.mint(address(zfm), 1_000_000 ether);

    WithdrawalSubsidyManager.SelectorConfig[] memory proc = new WithdrawalSubsidyManager.SelectorConfig[](1);
    proc[0] = WithdrawalSubsidyManager.SelectorConfig(SELECTOR_A, _opCfg(1 ether, 1000 ether));
    vm.prank(OWNER);
    zfm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        gasPriceCeilingWei: CEILING_WEI, maxPriorityFeeWei: CEILING_WEI, processor: proc, prover: _noCfg()
      })
    );
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 1 ether);
    assertEq(zfm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  // ─── price-feed validation (GK-840) ───

  function test_GivenNegativeFeedPrice_WhenPricingQueried_ThenReverts() external {
    priceFeed.setAnswer(-1);
    vm.expectRevert(Errors.WithdrawalSubsidyManager__NegativePrice.selector);
    fm.getPricing();
  }

  function test_GivenStaleFeed_WhenPricingQueried_ThenReverts() external {
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - (1 hours + 1)); // one second past the max age
    vm.expectRevert(Errors.WithdrawalSubsidyManager__StalePrice.selector);
    fm.getPricing();
  }

  function test_GivenFeedExactlyAtMaxAge_WhenPricingQueried_ThenAccepted() external {
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - 1 hours); // exactly the max age is still fresh
    WithdrawalSubsidyManager.PricingScalars memory p = fm.getPricing();
    assertEq(p.tokenWeiPerEth, TOKEN_WEI_PER_ETH);
  }

  // ─── isolation between processor / prover configs ───

  function test_GivenProcessorConfigOnly_WhenBatchProverQueried_ThenZero() external {
    _setProcessor(SELECTOR_A, 100_000, 1 ether, 1000 ether);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0);
    assertEq(fm.batchProverSubsidy(address(portal), ctxs, REWARD_RECIPIENT), 0);
  }

  // ─── portal/pool guards ───

  function test_GivenWrongPortal_ThenReverts() external {
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](0);
    vm.expectRevert(Errors.WithdrawalSubsidyManager__WrongPortal.selector);
    fm.batchWithdrawalSubsidy(address(0xdead), ctxs, false, REWARD_RECIPIENT);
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

  /// @dev Gas cost of `_gas` units, priced at the ceiling gas price and the feed's token/ETH rate.
  function _priced(uint256 _gas) internal pure returns (uint256) {
    return _gas * CEILING_WEI * TOKEN_WEI_PER_ETH / 1e18;
  }

  function _model(uint256 _procBase, uint256 _procPerItem, uint256 _provBase, uint256 _provPerItem)
    internal
    pure
    returns (WithdrawalSubsidyManager.GasModel memory)
  {
    return WithdrawalSubsidyManager.GasModel({
      processor: WithdrawalSubsidyManager.RailGasModel(_procBase, _procPerItem),
      prover: WithdrawalSubsidyManager.RailGasModel(_provBase, _provPerItem)
    });
  }

  /// @dev Overwrite the per-rail model, leaving the per-selector op gas mappings untouched (empty arrays).
  function _setModel(WithdrawalSubsidyManager.GasModel memory _m) internal {
    vm.prank(OWNER);
    fm.setGasModels(WithdrawalSubsidyManager.GasModels({gasModel: _m, processor: _noGas(), prover: _noGas()}));
  }

  function _setProcessor(bytes4 _selector, uint256 _opGas, uint256 _profit, uint256 _maxSub) internal {
    _setOp(_selector, _opGas, _profit, _maxSub, true);
  }

  function _setProver(bytes4 _selector, uint256 _opGas, uint256 _profit, uint256 _maxSub) internal {
    _setOp(_selector, _opGas, _profit, _maxSub, false);
  }

  /// @dev Set one selector's op gas + subsidy config on the chosen rail, preserving the current rail model
  ///      and pricing scalars.
  function _setOp(bytes4 _selector, uint256 _opGas, uint256 _profit, uint256 _maxSub, bool _processor) internal {
    _setOpCfg(_selector, _opGas, _opCfg(_profit, _maxSub), _processor);
  }

  function _setProcessorCfg(bytes4 _selector, uint256 _opGas, WithdrawalSubsidyManager.OperationConfig memory _cfg)
    internal
  {
    _setOpCfg(_selector, _opGas, _cfg, true);
  }

  function _setOpCfg(
    bytes4 _selector,
    uint256 _opGas,
    WithdrawalSubsidyManager.OperationConfig memory _cfg,
    bool _processor
  ) internal {
    WithdrawalSubsidyManager.SelectorGasModel[] memory g = new WithdrawalSubsidyManager.SelectorGasModel[](1);
    g[0] = WithdrawalSubsidyManager.SelectorGasModel(_selector, _opGas);
    WithdrawalSubsidyManager.SelectorConfig[] memory c = new WithdrawalSubsidyManager.SelectorConfig[](1);
    c[0] = WithdrawalSubsidyManager.SelectorConfig(_selector, _cfg);
    WithdrawalSubsidyManager.GasModels memory gm = WithdrawalSubsidyManager.GasModels({
      gasModel: fm.getGasModel(), processor: _processor ? g : _noGas(), prover: _processor ? _noGas() : g
    });
    WithdrawalSubsidyManager.PricingScalars memory ps = fm.getPricing();
    WithdrawalSubsidyManager.Pricing memory pr = WithdrawalSubsidyManager.Pricing({
      gasPriceCeilingWei: ps.gasPriceCeilingWei,
      maxPriorityFeeWei: ps.maxPriorityFeeWei,
      processor: _processor ? c : _noCfg(),
      prover: _processor ? _noCfg() : c
    });
    vm.startPrank(OWNER);
    fm.setGasModels(gm);
    fm.setPricing(pr);
    vm.stopPrank();
  }

  /// @dev Set the governance pricing scalars, leaving per-selector config untouched (empty arrays).
  function _setScalars(uint256 _ceiling, uint256 _maxPriority) internal {
    vm.prank(OWNER);
    fm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        gasPriceCeilingWei: _ceiling, maxPriorityFeeWei: _maxPriority, processor: _noCfg(), prover: _noCfg()
      })
    );
  }

  function _noGas() internal pure returns (WithdrawalSubsidyManager.SelectorGasModel[] memory) {
    return new WithdrawalSubsidyManager.SelectorGasModel[](0);
  }

  function _noCfg() internal pure returns (WithdrawalSubsidyManager.SelectorConfig[] memory) {
    return new WithdrawalSubsidyManager.SelectorConfig[](0);
  }

  /// @dev Min tip mirrors the deploy default: the profit target.
  function _opCfg(uint256 _profit, uint256 _maxSub)
    internal
    pure
    returns (WithdrawalSubsidyManager.OperationConfig memory)
  {
    return WithdrawalSubsidyManager.OperationConfig({
      fixedProfitToken: _profit, maxSubsidyToken: _maxSub, minTipToken: _profit
    });
  }

  /// @dev `n` contexts on one selector. The static model reads only the selector and tip, so recipient /
  ///      path / policy fields are left empty.
  function _ctxs(bytes4 _selector, uint256 _n) internal pure returns (ITippedPortal.RewardContext[] memory ctxs) {
    ctxs = new ITippedPortal.RewardContext[](_n);
    for (uint256 i = 0; i < _n; i++) {
      ctxs[i] = _ctx(_selector, 0);
    }
  }

  function _ctx(bytes4 _selector, uint256 _tip) internal pure returns (ITippedPortal.RewardContext memory) {
    return ITippedPortal.RewardContext({
      operationSelector: _selector, epochNumber: 0, messageLeafIndex: 0, pathLength: 0, tip: _tip, policyData: ""
    });
  }
}

/// @dev Trivial contract used as a "wrong token" address in the release test.
contract OxideMock {
  function transfer(address, uint256) external pure returns (bool) {
    return true;
  }
}
