// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxideExitFixedProfitSubsidyManager} from "@periphery/OxideExitFixedProfitSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

contract OxideExitFixedProfitSubsidyManagerTest is OxidePortalBase {
  OxideExitFixedProfitSubsidyManager internal fm;
  MockV3Aggregator internal priceFeed;

  bytes4 internal constant SELECTOR_A = 0x11111111;
  bytes4 internal constant SELECTOR_B = 0x22222222;
  address internal constant SOME_RECIPIENT = address(0xB0B);
  /// @dev Reward recipient with a warm (non-zero) token balance, so the reward-recipient cold-balance
  ///      premium is not charged; the zero-balance case is exercised in its own test.
  address internal constant REWARD_RECIPIENT = address(0x9E);

  /// @dev A "reasonable" gas-price ceiling of 10 gwei/gas.
  uint256 internal constant CEILING_WEI = 10 gwei;
  /// @dev The Chainlink stub prices ETH at $3000 (8-decimal feed); with an 18-decimal token that is
  ///      1 ETH == 3000e18 token-wei — the value `getPricing` derives and the gas-cost math expects.
  uint256 internal constant TOKEN_WEI_PER_ETH = 3000e18;

  function setUp() public virtual override {
    super.setUp();
    priceFeed = new MockV3Aggregator(8, 3000e8);
    fm = new OxideExitFixedProfitSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(priceFeed)));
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
    new OxideExitFixedProfitSubsidyManager(address(0), address(portal), AggregatorV3Interface(address(priceFeed)));
  }

  function test_GivenFeedWithoutCode_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.OxideExitFixedProfitSubsidyManager__FeedWithoutCode.selector);
    new OxideExitFixedProfitSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(0xFEED)));
  }

  // ─── setters ───

  function test_GivenNonOwner_WhenSetGasModels_ThenReverts() external {
    OxideExitFixedProfitSubsidyManager.GasModels memory m;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setGasModels(m);
  }

  function test_GivenNonOwner_WhenSetPricing_ThenReverts() external {
    OxideExitFixedProfitSubsidyManager.Pricing memory p;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setPricing(p);
  }

  function test_GivenOwner_WhenSetGasModels_ThenStores() external {
    OxideExitFixedProfitSubsidyManager.SelectorGasModel[] memory proc =
      new OxideExitFixedProfitSubsidyManager.SelectorGasModel[](1);
    proc[0] = OxideExitFixedProfitSubsidyManager.SelectorGasModel(SELECTOR_A, _opGas(100_000, 640));
    OxideExitFixedProfitSubsidyManager.SelectorGasModel[] memory prov =
      new OxideExitFixedProfitSubsidyManager.SelectorGasModel[](1);
    prov[0] = OxideExitFixedProfitSubsidyManager.SelectorGasModel(SELECTOR_B, _opGas(50_000, 320));
    vm.prank(OWNER);
    fm.setGasModels(
      OxideExitFixedProfitSubsidyManager.GasModels({
        gasModel: _model(47_000, 31_000, 250, 17_100, 3000),
        calldataGasModel: _calldataGasModel(320, 260, 200, 160, 32, 96),
        processor: proc,
        prover: prov
      })
    );

    (uint256 pBaseGas, uint256 pBaseCalldataGas) = fm.$processorGasModel(SELECTOR_A);
    assertEq(pBaseGas, 100_000);
    assertEq(pBaseCalldataGas, 640);
    (uint256 vBaseGas, uint256 vBaseCalldataGas) = fm.$proverGasModel(SELECTOR_B);
    assertEq(vBaseGas, 50_000);
    assertEq(vBaseCalldataGas, 320);

    OxideExitFixedProfitSubsidyManager.GasModel memory m = fm.getGasModel();
    assertEq(m.processorStrictBatchBaseGas, 47_000);
    assertEq(m.proverStrictBatchBaseGas, 31_000);
    assertEq(m.pathStepGas, 250);
    assertEq(m.zeroBalanceRecipientGasPremium, 17_100);
    assertEq(m.perFrozenNoteGas, 3000);

    (uint256 procBatchBaseCalldataGas,,,,,) = fm.$calldataGasModel();
    assertEq(procBatchBaseCalldataGas, 320);
  }

  function test_GivenOwner_WhenSetPricing_ThenStores() external {
    OxideExitFixedProfitSubsidyManager.SelectorConfig[] memory proc =
      new OxideExitFixedProfitSubsidyManager.SelectorConfig[](1);
    proc[0] = OxideExitFixedProfitSubsidyManager.SelectorConfig(SELECTOR_A, _opCfg(5 ether, 1 ether));
    OxideExitFixedProfitSubsidyManager.SelectorConfig[] memory prov =
      new OxideExitFixedProfitSubsidyManager.SelectorConfig[](1);
    prov[0] = OxideExitFixedProfitSubsidyManager.SelectorConfig(SELECTOR_B, _opCfg(3 ether, 2 ether));
    vm.prank(OWNER);
    fm.setPricing(
      OxideExitFixedProfitSubsidyManager.Pricing({
        gasPriceCeilingWei: 12 gwei, maxPriorityFeeWei: 3 gwei, processor: proc, prover: prov
      })
    );

    OxideExitFixedProfitSubsidyManager.PricingScalars memory p = fm.getPricing();
    assertEq(p.gasPriceCeilingWei, 12 gwei);
    assertEq(p.maxPriorityFeeWei, 3 gwei);
    // tokenWeiPerEth is not governance-set; it is the live feed rate ($3000, 8dp → 3000e18).
    assertEq(p.tokenWeiPerEth, TOKEN_WEI_PER_ETH);
    (uint256 pProfit, uint256 pMax) = fm.$processorConfig(SELECTOR_A);
    assertEq(pProfit, 5 ether);
    assertEq(pMax, 1 ether);
    (uint256 vProfit, uint256 vMax) = fm.$proverConfig(SELECTOR_B);
    assertEq(vProfit, 3 ether);
    assertEq(vMax, 2 ether);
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
    _setProcessor(SELECTOR_A, _cfg(100_000, 5 ether, 10 ether));
    _setModel(_model(0, 0, 200, 17_100, 0));
    vm.txGasPrice(CEILING_WEI);
    uint256 s = fm.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 0, SOME_RECIPIENT, 20), 0);
    assertEq(s, 0);
  }

  function test_PerOpProverSubsidyAlwaysZero() external {
    _setProver(SELECTOR_A, _cfg(100_000, 5 ether, 10 ether));
    _setModel(_model(0, 0, 200, 17_100, 0));
    vm.txGasPrice(CEILING_WEI);
    uint256 s = fm.proverSubsidy(address(portal), _ctx(SELECTOR_A, 0, SOME_RECIPIENT, 20), 0);
    assertEq(s, 0);
  }

  // ─── batch quoting: gas cost breakdown ───

  function test_GivenZeroConfig_WhenBatchWithdrawalQueried_ThenZero() external view {
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  function test_GivenPerOpFixedGas_WhenBatchWithdrawalQueried_ThenPricesGas() external {
    // 100k per op * 2 ops = 200k gas.
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    ctxs[1] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      200_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenBatchBaseGas_WhenBatchWithdrawalQueried_ThenAddsBatchOverhead() external {
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    _setModel(_model(47_000, 0, 0, 0, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    ctxs[1] = _ctx(SELECTOR_A, 0, address(0), 0);
    // 47k batch + 2 * 100k per-op = 247k
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      247_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  // ─── strict vs allowingSkip base gas selection ───

  function test_GivenWithdrawalBatch_WhenAllowingSkipFlagSet_ThenPicksMatchingProcessorBase() external {
    // Distinct strict / skip processor bases; the per-op config only lifts the subsidy cap (zero gas
    // and profit) so the batch base is the sole gas term.
    _setProcessor(SELECTOR_A, _cfg(0, 0, 1000 ether));
    _setModel(_modelBases(47_000, 60_000, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      47_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, true, REWARD_RECIPIENT),
      60_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenProverBatch_ThenUsesStrictBaseAndRejectsAllowingSkip() external {
    // The prover rail only supports the strict `processProverClaims` entrypoint; the `AllowingSkip` path is
    // rejected so a failed claim can't let a partial prover batch draw subsidy. The skip base is never used.
    _setProver(SELECTOR_A, _cfg(0, 0, 1000 ether));
    _setModel(_modelBases(0, 0, 31_000));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctxProver(SELECTOR_A, 0, 0);
    assertEq(
      fm.batchProverSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 31_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
    vm.expectRevert(Errors.OxideExitFixedProfitSubsidyManager__ProverAllowingSkipUnsupported.selector);
    fm.batchProverSubsidy(address(portal), ctxs, true, REWARD_RECIPIENT);
  }

  // ─── per-item Pool loop gas ───

  function test_GivenProcessorPerItemGas_WhenBatchWithdrawalQueried_ThenPicksMatchingPerItem() external {
    // Distinct strict / skip processor per-item gas; the flag selects which is charged once per op.
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 0, 0);
    m.processorStrictPerItemGas = 7000;
    m.processorSkipPerItemGas = 9000;
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    ctxs[1] = _ctx(SELECTOR_A, 0, address(0), 0);
    // strict: 2 * (100k Portal op + 7k Pool per-item) = 214k
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      214_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
    // skip: 2 * (100k + 9k) = 218k
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, true, REWARD_RECIPIENT),
      218_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenProverPerItemGas_WhenBatchProverQueried_ThenChargedPerItem() external {
    _setProver(SELECTOR_A, _cfg(50_000, 0, 1000 ether));
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 0, 0);
    m.proverStrictPerItemGas = 5000;
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctxProver(SELECTOR_A, 0, 0);
    ctxs[1] = _ctxProver(SELECTOR_A, 0, 0);
    // 2 * (50k Portal op + 5k Pool per-item) = 110k
    assertEq(
      fm.batchProverSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      110_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  // ─── release-tip gas ───

  function test_GivenReleaseTipGas_WhenBatchQueried_ThenChargedOnlyWhenTipNonZero() external {
    // Only the batch base + releaseTipGas participate: per-op gas and calldata are zero.
    _setProcessor(SELECTOR_A, _cfg(0, 1 ether, 1000 ether));
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 0, 0);
    m.releaseTipGas = 5000;
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);

    // Zero tip → no Portal release → no gas cost → subsidy is exactly the fixed profit.
    ITippedPortal.RewardContext[] memory zeroTip = new ITippedPortal.RewardContext[](1);
    zeroTip[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), zeroTip, false, REWARD_RECIPIENT), 1 ether);

    // Non-zero tip → releaseTipGas priced in; the tip is then credited against the required payout.
    uint256 releaseCost = 5000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18;
    ITippedPortal.RewardContext[] memory withTip = new ITippedPortal.RewardContext[](1);
    withTip[0] = _ctx(SELECTOR_A, 0.1 ether, address(0), 0);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), withTip, false, REWARD_RECIPIENT), 1 ether + releaseCost - 0.1 ether
    );
  }

  function test_GivenProverReleaseTipPremium_WhenBatchProverQueried_ThenChargedOnlyOnProverRailWithTip() external {
    // The prover rail's tip release finds the Portal escrow slot cold (the processor rail warms it via
    // in-call transfers), so it pays a premium over releaseTipGas — added only on the prover rail, and
    // only when the summed tip is non-zero.
    _setProcessor(SELECTOR_A, _cfg(0, 1 ether, 1000 ether));
    _setProver(SELECTOR_A, _cfg(0, 1 ether, 1000 ether));
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 0, 0);
    m.releaseTipGas = 5000;
    m.proverReleaseTipGasPremium = 3000;
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);

    // Processor rail with a tip: only releaseTipGas, no prover premium.
    uint256 releaseCost = 5000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18;
    ITippedPortal.RewardContext[] memory procTip = new ITippedPortal.RewardContext[](1);
    procTip[0] = _ctx(SELECTOR_A, 0.1 ether, address(0), 0);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), procTip, false, REWARD_RECIPIENT), 1 ether + releaseCost - 0.1 ether
    );

    // Prover rail with a tip: releaseTipGas + the escrow-cold premium.
    uint256 proverReleaseCost = (5000 + 3000) * 10 gwei * TOKEN_WEI_PER_ETH / 1e18;
    ITippedPortal.RewardContext[] memory provTip = new ITippedPortal.RewardContext[](1);
    provTip[0] = _ctxProver(SELECTOR_A, 0.1 ether, 0);
    assertEq(
      fm.batchProverSubsidy(address(portal), provTip, false, REWARD_RECIPIENT), 1 ether + proverReleaseCost - 0.1 ether
    );

    // Prover rail with zero tip: no tip release, so no premium (the always-warm subsidy release is base).
    ITippedPortal.RewardContext[] memory provNoTip = new ITippedPortal.RewardContext[](1);
    provNoTip[0] = _ctxProver(SELECTOR_A, 0, 0);
    assertEq(fm.batchProverSubsidy(address(portal), provNoTip, false, REWARD_RECIPIENT), 1 ether);
  }

  function test_GivenZeroBalanceRewardRecipient_WhenBatchQueried_ThenAddsPremiumOncePerBatch() external {
    // Only the reward-recipient premium participates: base / per-op / tip-release all zero, and the
    // withdrawal recipient is funded so the per-op zero-balance premium does not fire.
    _setProcessor(SELECTOR_A, _cfg(0, 1 ether, 1000 ether));
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 19_900, 0);
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);

    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 0, REWARD_RECIPIENT, 0);
    ctxs[1] = _ctx(SELECTOR_A, 0, REWARD_RECIPIENT, 0);

    // Warm reward recipient → no premium → subsidy is just the summed fixed profit (2 * 1 ether).
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 2 ether);

    // Zero-balance reward recipient → the premium is added once for the whole batch, not per op.
    uint256 premiumCost = 19_900 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18;
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, address(0xC0FFEE01)), 2 ether + premiumCost);
  }

  function test_GivenPathLength_WhenBatchProverQueried_ThenAddsPathStepGas() external {
    // 50k fixed + 200 * 20 path = 54k per op.
    _setProver(SELECTOR_A, _cfg(50_000, 0, 1000 ether));
    _setModel(_model(0, 0, 200, 0, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 20);
    assertEq(
      fm.batchProverSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 54_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenZeroBalanceRecipient_WhenBatchWithdrawalQueried_ThenAddsZeroBalancePremium() external {
    // Post-batch balance equals what the batch sent → the recipient held zero before → SSTORE premium applies.
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 17_100, 0));
    vm.txGasPrice(CEILING_WEI);
    address recipient = address(0xBEEF);
    underlying.mint(recipient, 5 ether);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctxWithAmount(SELECTOR_A, 0, recipient, 5 ether, 0);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      117_100 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenNonZeroBalanceRecipient_WhenBatchWithdrawalQueried_ThenNoZeroBalancePremium() external {
    // Post-batch balance exceeds what the batch sent → the recipient already held a balance → no premium.
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 17_100, 0));
    vm.txGasPrice(CEILING_WEI);
    address recipient = address(0xBEEF);
    underlying.mint(recipient, 8 ether);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctxWithAmount(SELECTOR_A, 0, recipient, 5 ether, 0);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      100_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenManyRecipientsMixedBalances_WhenBatchWithdrawalQueried_ThenPremiumPerZeroBefore() external {
    // Distinct recipients (the batch invariant): the premium is charged per recipient whose balance equals
    // what its op sent.
    //   rA (zero-before): sent 4, holds 4 → premium
    //   rB (zero-before): sent 5, holds 5 → premium
    //   rC (had balance): sent 3, holds 6 → no premium
    // Expected: 3 ops * 100k base + 2 premiums.
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 17_100, 0));
    vm.txGasPrice(CEILING_WEI);
    address rA = address(0xBEEF01);
    address rB = address(0xBEEF02);
    address rC = address(0xBEEF03);
    underlying.mint(rA, 4 ether);
    underlying.mint(rB, 5 ether);
    underlying.mint(rC, 6 ether);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](3);
    ctxs[0] = _ctxWithAmount(SELECTOR_A, 0, rA, 4 ether, 0);
    ctxs[1] = _ctxWithAmount(SELECTOR_A, 0, rB, 5 ether, 0);
    ctxs[2] = _ctxWithAmount(SELECTOR_A, 0, rC, 3 ether, 0);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      (300_000 + 2 * 17_100) * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenProverClaimEntrypoint_ThenNoZeroBalancePremium() external {
    // Prover claims short-circuit before decoding the withdraw shape — no zero-balance premium is charged.
    _setProver(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 17_100, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctxProver(SELECTOR_A, 0, 0);
    assertEq(
      fm.batchProverSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      100_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  // ─── selector-specific gas ───

  function test_GivenRefundWithdrawal_WhenBatchWithdrawalQueried_ThenAddsFrozenPathGas() external {
    // refundWithdrawal runs a second Merkle verify against the freeze-time out-hash. Since the
    // Portal enforces `frozenPath.length == currentPath.length`, the manager charges
    // `pathStepGas * pathLength` a second time using the context's `pathLength`.
    _setProcessor(IOxidePortal.refundWithdrawal.selector, _cfg(50_000, 0, 1000 ether));
    _setModel(_model(0, 0, 200, 0, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = ITippedPortal.RewardContext({
      operationSelector: IOxidePortal.refundWithdrawal.selector,
      epochNumber: 0,
      checkpointNumber: 0,
      messageLeafIndex: 0,
      pathLength: 10,
      tip: 0,
      policyData: abi.encode(IOxidePortal.OxidePortalWithdrawPolicyData({recipient: address(0), recipientAmount: 0}))
    });
    // 50k fixed + 200 * 10 (outbox) + 200 * 10 (frozen) = 54_000
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      54_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenRefundFrozenNotes_WhenBatchWithdrawalQueried_ThenAddsPerFrozenNoteGas() external {
    // refundFrozenNotes' proof-verification overhead scales with nullifier count.
    _setProcessor(IOxidePortal.refundFrozenNotes.selector, _cfg(80_000, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 0, 3000));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = ITippedPortal.RewardContext({
      operationSelector: IOxidePortal.refundFrozenNotes.selector,
      epochNumber: 0,
      checkpointNumber: 0,
      messageLeafIndex: 0,
      pathLength: 0,
      tip: 0,
      policyData: abi.encode(
        IOxidePortal.OxidePortalRefundFrozenNotesPolicyData({
          recipient: address(0), recipientAmount: 0, frozenNoteCount: 5
        })
      )
    });
    // 80k fixed + 3_000 * 5 nullifiers = 95_000
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      95_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  // ─── outbox-consume premium (first cold consume in a processor batch) ───

  function test_GivenOutboxConsumePremium_WhenProcessorBatchConsumes_ThenChargedPerConsumingOp() external {
    // `withdraw` consumes an outbox leaf, so each op is charged the cold `nullified` SSTORE premium (assumes
    // sparse buckets: each op is the first leaf in its 256-leaf word), scaling with op count.
    _setProcessor(IOxidePortal.withdraw.selector, _cfg(100_000, 0, 1000 ether));
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 0, 0);
    m.outboxConsumeGasPremium = 22_000;
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);

    ITippedPortal.RewardContext[] memory one = new ITippedPortal.RewardContext[](1);
    one[0] = _ctx(IOxidePortal.withdraw.selector, 0, address(0), 0);
    // 100k per-op + 22k premium = 122k
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), one, false, REWARD_RECIPIENT),
      122_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );

    ITippedPortal.RewardContext[] memory three = new ITippedPortal.RewardContext[](3);
    three[0] = _ctx(IOxidePortal.withdraw.selector, 0, address(0), 0);
    three[1] = _ctx(IOxidePortal.withdraw.selector, 0, address(0), 0);
    three[2] = _ctx(IOxidePortal.withdraw.selector, 0, address(0), 0);
    // 3 * (100k per-op + 22k premium) = 366k (premium scales per consuming op)
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), three, false, REWARD_RECIPIENT),
      366_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenOutboxConsumePremium_WhenRefundWithdrawalInBatch_ThenCharged() external {
    // `refundWithdrawal` also calls `OUTBOX.consume`, so it is charged the premium too.
    _setProcessor(IOxidePortal.refundWithdrawal.selector, _cfg(50_000, 0, 1000 ether));
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 0, 0);
    m.outboxConsumeGasPremium = 22_000;
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(IOxidePortal.refundWithdrawal.selector, 0, address(0), 0);
    // 50k per-op + 22k premium = 72k
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      72_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenOutboxConsumePremium_WhenNonConsumingSelector_ThenNotCharged() external {
    // `refundFrozenNotes` verifies a proof and touches the nullifier set, not the outbox — no premium.
    _setProcessor(IOxidePortal.refundFrozenNotes.selector, _cfg(80_000, 0, 1000 ether));
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 0, 0);
    m.outboxConsumeGasPremium = 22_000;
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = ITippedPortal.RewardContext({
      operationSelector: IOxidePortal.refundFrozenNotes.selector,
      epochNumber: 0,
      checkpointNumber: 0,
      messageLeafIndex: 0,
      pathLength: 0,
      tip: 0,
      policyData: abi.encode(
        IOxidePortal.OxidePortalRefundFrozenNotesPolicyData({
          recipient: address(0), recipientAmount: 0, frozenNoteCount: 0
        })
      )
    });
    // 80k per-op, no premium
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      80_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenOutboxConsumePremium_WhenProverBatch_ThenNotCharged() external {
    // Prover claims never consume an outbox leaf (membership is read-only), so the premium never applies.
    _setProver(IOxidePortal.withdraw.selector, _cfg(100_000, 0, 1000 ether));
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 0, 0);
    m.outboxConsumeGasPremium = 22_000;
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctxProver(IOxidePortal.withdraw.selector, 0, 0);
    assertEq(
      fm.batchProverSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      100_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  // ─── cold-start premium (first-tx cold access, once per batch, rail-specific) ───

  function test_GivenColdStartPremium_WhenBatchQueried_ThenChargedOncePerBatchPerRail() external {
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    _setProver(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 0, 0);
    m.processorColdStartGasPremium = 15_000;
    m.proverColdStartGasPremium = 7000;
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);

    // Processor: 15k added once regardless of op count.
    ITippedPortal.RewardContext[] memory two = new ITippedPortal.RewardContext[](2);
    two[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    two[1] = _ctx(SELECTOR_A, 0, address(0), 0);
    // 2 * 100k + 15k once = 215k
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), two, false, REWARD_RECIPIENT),
      215_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );

    // Prover: its own (smaller) premium, once.
    ITippedPortal.RewardContext[] memory oneProver = new ITippedPortal.RewardContext[](1);
    oneProver[0] = _ctxProver(SELECTOR_A, 0, 0);
    // 100k + 7k once = 107k
    assertEq(
      fm.batchProverSubsidy(address(portal), oneProver, false, REWARD_RECIPIENT),
      107_000 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenColdStartPremium_WhenEmptyBatch_ThenNotCharged() external {
    // No ops ⇒ no transaction to price ⇒ no cold-start.
    OxideExitFixedProfitSubsidyManager.GasModel memory m = _model(0, 0, 0, 0, 0);
    m.processorColdStartGasPremium = 15_000;
    m.proverColdStartGasPremium = 7000;
    _setModel(m);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory none = new ITippedPortal.RewardContext[](0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), none, false, REWARD_RECIPIENT), 0);
  }

  // ─── calldata gas ───

  function test_GivenBatchBaseCalldata_WhenBatchWithdrawalQueried_ThenPricesBatchFraming() external {
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 0, 0));
    _setCalldataGasModel(_calldataGasModel(500, 0, 0, 0, 0, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    // 100k exec + 500 batch-framing calldata gas = 100_500.
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      100_500 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenPerOpAndPerWithdrawalCalldata_WhenBatchWithdrawalQueried_ThenPricesBoth() external {
    _setProcessor(SELECTOR_A, _cfgCd(100_000, 128, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 0, 0));
    _setCalldataGasModel(_calldataGasModel(0, 0, 256, 0, 0, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    // 100k exec + 128 op-base + 256 per-withdrawal calldata gas = 100_384.
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      100_384 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenPathLength_WhenBatchWithdrawalQueried_ThenPricesPerPathStepCalldata() external {
    _setProcessor(SELECTOR_A, _cfg(50_000, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 0, 0));
    _setCalldataGasModel(_calldataGasModel(0, 0, 0, 0, 32, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 10);
    // 50k exec + 32 gas/step * 10 path = 50_320.
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      50_320 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenRefundWithdrawal_WhenBatchWithdrawalQueried_ThenChargesPathCalldataTwice() external {
    _setProcessor(IOxidePortal.refundWithdrawal.selector, _cfg(50_000, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 0, 0));
    _setCalldataGasModel(_calldataGasModel(0, 0, 0, 0, 32, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = ITippedPortal.RewardContext({
      operationSelector: IOxidePortal.refundWithdrawal.selector,
      epochNumber: 0,
      checkpointNumber: 0,
      messageLeafIndex: 0,
      pathLength: 10,
      tip: 0,
      policyData: abi.encode(IOxidePortal.OxidePortalWithdrawPolicyData({recipient: address(0), recipientAmount: 0}))
    });
    // 50k exec + 32/step * 10 current path + 32/step * 10 freeze-snapshot path = 50_640.
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      50_640 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenRefundFrozenNotes_WhenBatchWithdrawalQueried_ThenPricesPerFrozenNoteCalldata() external {
    _setProcessor(IOxidePortal.refundFrozenNotes.selector, _cfg(80_000, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 0, 0));
    _setCalldataGasModel(_calldataGasModel(0, 0, 0, 0, 0, 96));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = ITippedPortal.RewardContext({
      operationSelector: IOxidePortal.refundFrozenNotes.selector,
      epochNumber: 0,
      checkpointNumber: 0,
      messageLeafIndex: 0,
      pathLength: 0,
      tip: 0,
      policyData: abi.encode(
        IOxidePortal.OxidePortalRefundFrozenNotesPolicyData({
          recipient: address(0), recipientAmount: 0, frozenNoteCount: 5
        })
      )
    });
    // 80k exec + 96 gas/note * 5 notes = 80_480.
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      80_480 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenProverBatch_WhenQueried_ThenUsesProverCalldataFraming() external {
    // The withdrawal-rail sizes (9999, 8888) are sentinels: a prover batch must ignore them.
    _setProver(SELECTOR_A, _cfgCd(50_000, 64, 0, 1000 ether));
    _setModel(_model(0, 0, 0, 0, 0));
    _setCalldataGasModel(_calldataGasModel(9999, 300, 8888, 200, 32, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctxProver(SELECTOR_A, 0, 10);
    // 50k exec + 300 prover batch-base + 64 op-base + 200 per-claim + 32/step * 10 path calldata gas = 50_884.
    assertEq(
      fm.batchProverSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 50_884 * 10 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  // ─── gas-price ceiling ───

  function test_GivenTxGasPriceBelowCeiling_ThenPricedAtTxGasPrice() external {
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    vm.txGasPrice(1 gwei);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      100_000 * 1 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenTxGasPriceAboveCeiling_ThenClampedAtCeiling() external {
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    vm.txGasPrice(1000 gwei);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      100_000 * CEILING_WEI * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  // ─── basefee + max-priority-fee cap ───

  function test_GivenTipAboveMaxPriorityFee_ThenPricedAtBasefeePlusMaxPriorityFee() external {
    _setProcessor(SELECTOR_A, _cfg(100_000, 0, 1000 ether));
    _setScalars(CEILING_WEI, 2 gwei);
    vm.fee(3 gwei); // block.basefee
    vm.txGasPrice(8 gwei); // tip 5 gwei > maxPriorityFee 2 gwei, effective price still under the 10 gwei ceiling
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    // Basefee is reimbursed in full plus the capped tip: effective price is 3 + 2 = 5 gwei, not tx.gasprice.
    assertEq(
      fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT),
      100_000 * 5 gwei * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  // ─── ceiling / oracle rate clamp gas-cost component to zero, leaving fixedProfit intact ───

  function test_GivenZeroCeiling_ThenGasCostClampsToZero() external {
    // Zero ceiling clamps the effective gas price to zero, so the gas-cost component drops out
    // and the subsidy is exactly the configured fixed profit (payouts still happen).
    _setProcessor(SELECTOR_A, _cfg(100_000, 1 ether, 1000 ether));
    _setScalars(0, CEILING_WEI);
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 1 ether);
  }

  function test_GivenZeroFeedPrice_ThenGasCostClampsToZero() external {
    // A zero ETH/USD feed price makes the token gas cost zero, so the subsidy is exactly the fixed profit.
    MockV3Aggregator zeroFeed = new MockV3Aggregator(8, 0);
    OxideExitFixedProfitSubsidyManager zfm =
      new OxideExitFixedProfitSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(zeroFeed)));
    underlying.mint(address(zfm), 1_000_000 ether);

    OxideExitFixedProfitSubsidyManager.SelectorConfig[] memory proc =
      new OxideExitFixedProfitSubsidyManager.SelectorConfig[](1);
    proc[0] = OxideExitFixedProfitSubsidyManager.SelectorConfig(SELECTOR_A, _opCfg(1 ether, 1000 ether));
    vm.prank(OWNER);
    zfm.setPricing(
      OxideExitFixedProfitSubsidyManager.Pricing({
        gasPriceCeilingWei: CEILING_WEI, maxPriorityFeeWei: CEILING_WEI, processor: proc, prover: _noCfg()
      })
    );
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(zfm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 1 ether);
  }

  function test_GivenZeroMaxSubsidy_ThenBatchSubsidyIsZero() external {
    // The proper "no payout" sentinel is `maxSubsidyToken = 0` on the per-selector config.
    _setProcessor(SELECTOR_A, _cfg(100_000, 1 ether, 0));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  // ─── fixed profit + total-tip credit ───

  function test_GivenFixedProfitAndZeroTip_ThenSubsidyIncludesFullProfit() external {
    // 2 ops, 0.5 ether profit each → summedProfit = 1 ether.
    // Gas: 2 * 100k = 200k → 200k * 10 gwei * 3000e18 / 1e18 = 6 ether gas cost.
    // Required = 7 ether, tip = 0 → subsidy = 7 ether.
    _setProcessor(SELECTOR_A, _cfg(100_000, 0.5 ether, 1000 ether));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    ctxs[1] = _ctx(SELECTOR_A, 0, address(0), 0);
    uint256 gasCost = 200_000 * CEILING_WEI * TOKEN_WEI_PER_ETH / 1e18;
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 1 ether + gasCost);
  }

  function test_GivenTotalTipCoversRequired_ThenSubsidyIsZero() external {
    _setProcessor(SELECTOR_A, _cfg(100_000, 0.5 ether, 1000 ether));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 10 ether, address(0), 0);
    // Required = 0.5 + 3 ether gas cost = 3.5. Total tip 10 exceeds it.
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  function test_GivenTotalTipPartiallyCovers_ThenSubsidyIsRemainder() external {
    _setProcessor(SELECTOR_A, _cfg(100_000, 0.5 ether, 1000 ether));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0.1 ether, address(0), 0);
    uint256 gasCost = 100_000 * CEILING_WEI * TOKEN_WEI_PER_ETH / 1e18;
    uint256 required = 0.5 ether + gasCost;
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), required - 0.1 ether);
  }

  // ─── caps + budget ───

  function test_GivenSummedRequiredExceedsSummedMax_ThenCappedAtSummedMax() external {
    // Per-op max 0.1 ether × 2 ops → summed max 0.2 ether. Required huge (100 ether profit per op).
    _setProcessor(SELECTOR_A, _cfg(100_000, 100 ether, 0.1 ether));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](2);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    ctxs[1] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0.2 ether);
  }

  function test_GivenInsufficientBudget_ThenZero() external {
    _setProcessor(SELECTOR_A, _cfg(100_000, 1 ether, 10 ether));
    vm.txGasPrice(CEILING_WEI);
    // Drain the manager's escrow so it can't cover the quote it would otherwise emit.
    deal(address(underlying), address(fm), 0);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(fm.batchWithdrawalSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  // ─── portal/pool guards ───

  function test_GivenWrongPortal_ThenReverts() external {
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](0);
    vm.expectRevert(Errors.OxideExitFixedProfitSubsidyManager__WrongPortal.selector);
    fm.batchWithdrawalSubsidy(address(0xdead), ctxs, false, REWARD_RECIPIENT);
  }

  function test_GivenNonPoolCaller_WhenReleaseCalled_ThenReverts() external {
    vm.expectRevert(Errors.OxideExitFixedProfitSubsidyManager__UnauthorizedPool.selector);
    fm.release(IERC20(address(underlying)), 1, address(this));
  }

  function test_GivenWrongToken_WhenReleaseCalled_ThenReverts() external {
    address fakeToken = address(new OxideMock());
    vm.prank(address(pool));
    vm.expectRevert(Errors.OxideExitFixedProfitSubsidyManager__WrongToken.selector);
    fm.release(IERC20(fakeToken), 1, address(this));
  }

  function test_GivenPoolCallerAndCorrectToken_WhenReleaseCalled_ThenTransfers() external {
    vm.prank(address(pool));
    fm.release(IERC20(address(underlying)), 1 ether, address(this));
    assertEq(underlying.balanceOf(address(this)), 1 ether);
  }

  // ─── isolation between processor / prover configs ───

  function test_GivenProcessorConfigOnly_WhenBatchProverQueried_ThenZero() external {
    _setProcessor(SELECTOR_A, _cfg(100_000, 1 ether, 1000 ether));
    vm.txGasPrice(CEILING_WEI);
    ITippedPortal.RewardContext[] memory ctxs = new ITippedPortal.RewardContext[](1);
    ctxs[0] = _ctx(SELECTOR_A, 0, address(0), 0);
    assertEq(fm.batchProverSubsidy(address(portal), ctxs, false, REWARD_RECIPIENT), 0);
  }

  // ─── depositSubsidy ───

  function test_GivenDepositSubsidyQueried_ThenZero() external view {
    assertEq(fm.depositSubsidy(address(portal), IERC20(address(underlying)), 100), 0);
  }

  // ─── helpers ───

  /// @dev A selector's gas model + profit config bundled, so tests set both in one `_setProcessor` /
  ///      `_setProver` call after the on-chain split.
  struct OpParams {
    uint256 baseGas;
    uint256 baseCalldataGas;
    uint256 fixedProfitToken;
    uint256 maxSubsidyToken;
  }

  function _setProcessor(bytes4 _selector, OpParams memory _p) internal {
    OxideExitFixedProfitSubsidyManager.SelectorGasModel[] memory g =
      new OxideExitFixedProfitSubsidyManager.SelectorGasModel[](1);
    g[0] = OxideExitFixedProfitSubsidyManager.SelectorGasModel(_selector, _opGas(_p.baseGas, _p.baseCalldataGas));
    OxideExitFixedProfitSubsidyManager.SelectorConfig[] memory c =
      new OxideExitFixedProfitSubsidyManager.SelectorConfig[](1);
    c[0] = OxideExitFixedProfitSubsidyManager.SelectorConfig(_selector, _opCfg(_p.fixedProfitToken, _p.maxSubsidyToken));
    // Build the merged structs (which read current state) before pranking, so the single-shot prank lands on
    // the setter, not on a view call in the argument.
    OxideExitFixedProfitSubsidyManager.GasModels memory gm = _mergeGasModels(g, _noGas());
    OxideExitFixedProfitSubsidyManager.Pricing memory pr = _mergePricing(c, _noCfg());
    vm.startPrank(OWNER);
    fm.setGasModels(gm);
    fm.setPricing(pr);
    vm.stopPrank();
  }

  function _setProver(bytes4 _selector, OpParams memory _p) internal {
    OxideExitFixedProfitSubsidyManager.SelectorGasModel[] memory g =
      new OxideExitFixedProfitSubsidyManager.SelectorGasModel[](1);
    g[0] = OxideExitFixedProfitSubsidyManager.SelectorGasModel(_selector, _opGas(_p.baseGas, _p.baseCalldataGas));
    OxideExitFixedProfitSubsidyManager.SelectorConfig[] memory c =
      new OxideExitFixedProfitSubsidyManager.SelectorConfig[](1);
    c[0] = OxideExitFixedProfitSubsidyManager.SelectorConfig(_selector, _opCfg(_p.fixedProfitToken, _p.maxSubsidyToken));
    OxideExitFixedProfitSubsidyManager.GasModels memory gm = _mergeGasModels(_noGas(), g);
    OxideExitFixedProfitSubsidyManager.Pricing memory pr = _mergePricing(_noCfg(), c);
    vm.startPrank(OWNER);
    fm.setGasModels(gm);
    fm.setPricing(pr);
    vm.stopPrank();
  }

  function _setModel(OxideExitFixedProfitSubsidyManager.GasModel memory _m) internal {
    OxideExitFixedProfitSubsidyManager.GasModels memory gm = OxideExitFixedProfitSubsidyManager.GasModels({
      gasModel: _m, calldataGasModel: _currentCalldataGasModel(), processor: _noGas(), prover: _noGas()
    });
    vm.prank(OWNER);
    fm.setGasModels(gm);
  }

  function _setCalldataGasModel(OxideExitFixedProfitSubsidyManager.CalldataGasModel memory _m) internal {
    OxideExitFixedProfitSubsidyManager.GasModels memory gm = OxideExitFixedProfitSubsidyManager.GasModels({
      gasModel: fm.getGasModel(), calldataGasModel: _m, processor: _noGas(), prover: _noGas()
    });
    vm.prank(OWNER);
    fm.setGasModels(gm);
  }

  /// @dev Set the governance pricing scalars, leaving per-selector config untouched (empty arrays).
  function _setScalars(uint256 _ceiling, uint256 _maxPriority) internal {
    vm.prank(OWNER);
    fm.setPricing(
      OxideExitFixedProfitSubsidyManager.Pricing({
        gasPriceCeilingWei: _ceiling, maxPriorityFeeWei: _maxPriority, processor: _noCfg(), prover: _noCfg()
      })
    );
  }

  // The consolidated setters are all-or-nothing over the shared model / scalars; these read current on-chain
  // state so a helper can update only the per-selector entries it passes and leave everything else in place.
  function _noGas() internal pure returns (OxideExitFixedProfitSubsidyManager.SelectorGasModel[] memory) {
    return new OxideExitFixedProfitSubsidyManager.SelectorGasModel[](0);
  }

  function _noCfg() internal pure returns (OxideExitFixedProfitSubsidyManager.SelectorConfig[] memory) {
    return new OxideExitFixedProfitSubsidyManager.SelectorConfig[](0);
  }

  function _currentCalldataGasModel()
    internal
    view
    returns (OxideExitFixedProfitSubsidyManager.CalldataGasModel memory)
  {
    (uint256 a, uint256 b, uint256 c, uint256 d, uint256 e, uint256 f) = fm.$calldataGasModel();
    return OxideExitFixedProfitSubsidyManager.CalldataGasModel(a, b, c, d, e, f);
  }

  function _mergeGasModels(
    OxideExitFixedProfitSubsidyManager.SelectorGasModel[] memory _proc,
    OxideExitFixedProfitSubsidyManager.SelectorGasModel[] memory _prov
  ) internal view returns (OxideExitFixedProfitSubsidyManager.GasModels memory) {
    return OxideExitFixedProfitSubsidyManager.GasModels({
      gasModel: fm.getGasModel(), calldataGasModel: _currentCalldataGasModel(), processor: _proc, prover: _prov
    });
  }

  function _mergePricing(
    OxideExitFixedProfitSubsidyManager.SelectorConfig[] memory _proc,
    OxideExitFixedProfitSubsidyManager.SelectorConfig[] memory _prov
  ) internal view returns (OxideExitFixedProfitSubsidyManager.Pricing memory) {
    OxideExitFixedProfitSubsidyManager.PricingScalars memory p = fm.getPricing();
    return OxideExitFixedProfitSubsidyManager.Pricing({
      gasPriceCeilingWei: p.gasPriceCeilingWei, maxPriorityFeeWei: p.maxPriorityFeeWei, processor: _proc, prover: _prov
    });
  }

  function _opGas(uint256 _baseGas, uint256 _baseCalldataGas)
    internal
    pure
    returns (OxideExitFixedProfitSubsidyManager.OperationGasModel memory)
  {
    return OxideExitFixedProfitSubsidyManager.OperationGasModel({baseGas: _baseGas, baseCalldataGas: _baseCalldataGas});
  }

  function _opCfg(uint256 _profit, uint256 _maxSub)
    internal
    pure
    returns (OxideExitFixedProfitSubsidyManager.OperationConfig memory)
  {
    return OxideExitFixedProfitSubsidyManager.OperationConfig({fixedProfitToken: _profit, maxSubsidyToken: _maxSub});
  }

  function _cfg(uint256 _baseGas, uint256 _profit, uint256 _maxSub) internal pure returns (OpParams memory) {
    return _cfgCd(_baseGas, 0, _profit, _maxSub);
  }

  function _cfgCd(uint256 _baseGas, uint256 _baseCalldataGas, uint256 _profit, uint256 _maxSub)
    internal
    pure
    returns (OpParams memory)
  {
    return OpParams({
      baseGas: _baseGas, baseCalldataGas: _baseCalldataGas, fixedProfitToken: _profit, maxSubsidyToken: _maxSub
    });
  }

  /// @dev Maps a single processor base onto both the strict and allowingSkip fields, so the strict/skip
  ///      distinction is invisible to tests that don't exercise it; the prover rail is strict-only.
  function _model(
    uint256 _processorBatchBase,
    uint256 _proverBatchBase,
    uint256 _pathStep,
    uint256 _zeroBal,
    uint256 _perNullifier
  ) internal pure returns (OxideExitFixedProfitSubsidyManager.GasModel memory model) {
    model = _modelBases(_processorBatchBase, _processorBatchBase, _proverBatchBase);
    model.pathStepGas = _pathStep;
    model.zeroBalanceRecipientGasPremium = _zeroBal;
    model.perFrozenNoteGas = _perNullifier;
  }

  /// @dev GasModel with distinct strict / allowingSkip processor base gases and a strict prover base; all
  ///      other terms zero.
  function _modelBases(uint256 _procStrict, uint256 _procSkip, uint256 _provStrict)
    internal
    pure
    returns (OxideExitFixedProfitSubsidyManager.GasModel memory)
  {
    return OxideExitFixedProfitSubsidyManager.GasModel({
      processorStrictBatchBaseGas: _procStrict,
      processorSkipBatchBaseGas: _procSkip,
      proverStrictBatchBaseGas: _provStrict,
      processorStrictPerItemGas: 0,
      processorSkipPerItemGas: 0,
      proverStrictPerItemGas: 0,
      pathStepGas: 0,
      zeroBalanceRecipientGasPremium: 0,
      perFrozenNoteGas: 0,
      releaseTipGas: 0,
      proverReleaseTipGasPremium: 0,
      outboxConsumeGasPremium: 0,
      processorColdStartGasPremium: 0,
      proverColdStartGasPremium: 0
    });
  }

  function _calldataGasModel(
    uint256 _processorBatchBase,
    uint256 _proverBatchBase,
    uint256 _perWithdrawal,
    uint256 _perProverClaim,
    uint256 _perPathStep,
    uint256 _perFrozenNote
  ) internal pure returns (OxideExitFixedProfitSubsidyManager.CalldataGasModel memory) {
    return OxideExitFixedProfitSubsidyManager.CalldataGasModel({
      processorBatchBaseCalldataGas: _processorBatchBase,
      proverBatchBaseCalldataGas: _proverBatchBase,
      perWithdrawalCalldataGas: _perWithdrawal,
      perProverClaimCalldataGas: _perProverClaim,
      perPathStepCalldataGas: _perPathStep,
      perFrozenNoteCalldataGas: _perFrozenNote
    });
  }

  function _ctx(bytes4 _selector, uint256 _tip, address _recipient, uint256 _pathLength)
    internal
    pure
    returns (ITippedPortal.RewardContext memory)
  {
    return _withdrawCtx(_selector, _tip, _pathLength, _recipient, 0);
  }

  function _ctxWithAmount(
    bytes4 _selector,
    uint256 _tip,
    address _recipient,
    uint256 _recipientAmount,
    uint256 _pathLength
  ) internal pure returns (ITippedPortal.RewardContext memory) {
    return _withdrawCtx(_selector, _tip, _pathLength, _recipient, _recipientAmount);
  }

  function _ctxProver(bytes4 _selector, uint256 _tip, uint256 _pathLength)
    internal
    pure
    returns (ITippedPortal.RewardContext memory)
  {
    return ITippedPortal.RewardContext({
      operationSelector: _selector,
      epochNumber: 0,
      checkpointNumber: 0,
      messageLeafIndex: 0,
      pathLength: _pathLength,
      tip: _tip,
      policyData: abi.encode(IOxidePortal.OxidePortalProverClaimPolicyData({recipient: address(0), recipientAmount: 0}))
    });
  }

  function _withdrawCtx(
    bytes4 _selector,
    uint256 _tip,
    uint256 _pathLength,
    address _recipient,
    uint256 _recipientAmount
  ) internal pure returns (ITippedPortal.RewardContext memory) {
    return ITippedPortal.RewardContext({
      operationSelector: _selector,
      epochNumber: 0,
      checkpointNumber: 0,
      messageLeafIndex: 0,
      pathLength: _pathLength,
      tip: _tip,
      policyData: abi.encode(
        IOxidePortal.OxidePortalWithdrawPolicyData({recipient: _recipient, recipientAmount: _recipientAmount})
      )
    });
  }
}

/// @dev Trivial contract used as a "wrong token" address in the release test.
contract OxideMock {
  function transfer(address, uint256) external pure returns (bool) {
    return true;
  }
}
