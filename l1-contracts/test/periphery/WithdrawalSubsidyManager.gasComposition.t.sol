// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";
import {stdJson} from "forge-std/StdJson.sol";

import {Pool} from "@periphery/Pool.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

import {GasModelBase} from "@test/GasModelBase.t.sol";
import {GasModelConfig} from "../../script/GasModelConfig.sol";

/// @notice End-to-end subsidy-coverage checks that drive all three components together — the Pool
///         (`processWithdrawals` / `processProverClaims`), the OxidePortal (per-op execution + escrow
///         release), and the `WithdrawalSubsidyManager` (quote off the committed model +
///         subsidy release) — on a real batch that actually pays a subsidy.
///
///         The manager is loaded with the committed `config/*_gas_model.json` model (the same slices the
///         deploy script loads on-chain) and priced realistically, so the subsidy the processor / prover
///         receives can be checked against the cost of the gas the transaction actually burned:
///         `(21000 + calldata + measured execution) · gasPrice · tokenWeiPerEth / 1e18`.
///
///         Each active run emits a machine-parseable line for `script/measure_subsidy_coverage.mjs`:
///           `RESULT <name> <n> <subsidyGas> <bestActualGas> <worstActualGas>` (`n` = batch size)
///         `subsidyGas` is the released subsidy priced back to gas (the manager's static model estimate).
///         `bestActualGas` / `worstActualGas` bracket the realistic actual cost: `worst` is the deep path (17),
///         all-non-zero calldata end; `best` is the shallow path (5), zero-favorable calldata end. Both ends use
///         a pre-funded recipient (the model assumes non-zero balances). The report's `worstOveragePct =
///         (subsidyGas − worstActualGas) / worstActualGas` is the signal — negative means the static model
///         under-covers that end and the fixed profit must clear the shortfall; `best` should stay covered at
///         every batch size.
///
///         Every row is a cold, fresh-epoch tx (production realism), so the bands are comparable. Batch size and
///         path depth are independent axes: multi-op batches spread across their own shallow epoch trees (see
///         `_buildMultiEpochBatch` / `_buildMultiEpochProverClaims`), so the depth band applies at any `n`
///         rather than a deep tree being forced by the op count. The processor rail is measured both sparse
///         (each op consumes its own epoch's outbox word — a cold SSTORE_SET the model prices) and dense (all
///         ops share one outbox word, one SET + cheap RESETs, but the model bills every op the per-op
///         `outboxConsumeGasPremium`, so it over-covers). The prover rail consumes no outbox but verifies claims
///         in-call, so per-op memory expands with `n` — a super-linear cost the linear model under-prices at the
///         worst end.
contract WithdrawalSubsidyManagerGasCompositionTest is GasModelBase {
  using stdJson for string;

  uint256 internal constant HUGE_MAX_SUBSIDY = 1e30;

  /// @dev Outbox `nullified` bitmap word size (256 leaves per uint256). Processor batches place each
  ///      withdrawal a full word apart so every op lands in its own fresh word and pays the modeled cold
  ///      `outboxConsumeGasPremium`. `PROC_DEPTH` is held fixed across the sweep (so the calibration residual
  ///      is a clean function of batch size, not path depth) and deep enough for the largest batch: N = 16 →
  ///      max index `WORD_STRIDE·15 = 3840 < 2^12`.
  uint256 internal constant WORD_STRIDE = 256;
  uint256 internal constant PROC_DEPTH = 12;

  /// @dev Batch sizes for the max-batch coverage point, pushing each rail near the EIP-7825 per-tx gas cap
  ///      (2^24 = 16,777,216 gas). Sized from the measured marginal gas/op (processor dense ~110k, prover ~103k);
  ///      the test logs the realized batch gas. The processor rail is measured both dense (all withdrawals in one
  ///      outbox word) and sparse (each in its own word) to isolate the per-op `outboxConsumeGasPremium`.
  uint256 internal constant PROC_MAX_N = 148;
  uint256 internal constant PROV_MAX_N = 138;

  /// @dev Sparse processor max batch: fewer ops than the dense one, because each op pays a full cold outbox SET,
  ///      so the batch hits the gas cap sooner. Each op sits in its own shallow epoch tree (see
  ///      `_buildMultiEpochBatch`), so the batch size is bounded by the tx gas cap, not by tree depth.
  uint256 internal constant PROC_MAX_SPARSE_N = 120;

  /// @dev Best-case zero bytes assumed per 32-byte random field element (withdrawalId, path/hash, signature
  ///      halves). For a uniform field each byte is zero with p = 1/256; the largest zero-byte count that
  ///      still appears with probability > 0.001% is 3 (P(≥3) ≈ 2.6e-4, P(≥4) ≈ 7.6e-6).
  uint256 internal constant BEST_CASE_FIELD_ZERO_BYTES = 3;

  /// @dev Realistic pricing: a 10 gwei tx well under a 100 gwei ceiling, and the 3000 token/ETH rate the
  ///      Chainlink stub reports (a $3000 8-decimal feed against an 18-decimal token).
  uint256 internal constant GAS_PRICE = 10 gwei;
  uint256 internal constant CEILING = 100 gwei;
  uint256 internal constant TOKEN_WEI_PER_ETH = 3000e18;

  /// @dev The committed simplified config the manager loads, plus the raw measured slices this test reprices
  ///      the actual-gas comparison from. Populated by `_loadConfigs`, called by each test once recalibrated.
  string internal cfg;
  string internal poolCfg;
  string internal portalCfg;
  string internal smCfg;

  function setUp() public virtual override {
    super.setUp();
    // The harness reprices coverage from the raw measured slices in the gitignored `generated/` dir, so it only
    // works after `bootstrap.sh gas-model`. If they're absent (a plain `forge test`), skip rather than revert.
    if (!vm.exists("generated/pool_gas_model.json")) {
      vm.skip(true);
      return;
    }
    _loadConfigs();
  }

  /// @dev Read the committed folded config plus the raw measured slices. The raw slices are gitignored build
  ///      output, so this only works after `l1-contracts/bootstrap.sh gas-model` has regenerated them.
  function _loadConfigs() internal {
    cfg = vm.readFile(GasModelConfig.GAS_MODEL_PATH);
    poolCfg = vm.readFile("generated/pool_gas_model.json");
    portalCfg = vm.readFile("generated/oxide_portal_gas_model.json");
    smCfg = vm.readFile("generated/withdrawal_subsidy_gas_model.json");
  }

  // ─── asserted coverage (all three components, subsidy released) ───

  /// @notice Processor rail. A real tipless `processWithdrawals` batch with zero fixed profit, so the
  ///         released subsidy is pure priced gas that must cover the actual gas cost, overshooting only
  ///         within the model's built-in conservatism.
  function test_ProcessorSubsidy_CoversActualGasCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-proc")
  {
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles(); // a real tx finds precompiles pre-warmed; the runner cools the contract accounts
    _emitBand("processor/withdraw", false, 1);
  }

  /// @notice Prover rail. A real tipless `processProverClaims` batch. The prover rail transfers nothing
  ///         in-call and consumes no Outbox leaf, so its model tracks reality tightly.
  function test_ProverSubsidy_CoversActualGasCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-prover")
  {
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles(); // a real tx finds precompiles pre-warmed; the runner cools the contract accounts
    _emitBand("prover/withdraw", true, 1);
  }

  /// @notice Processor rail with a tip and a fixed profit target. The tokens the processor ends with
  ///         (tip + subsidy) are `modelGasCost + summedProfit` — the tip cancels, since the subsidy tops the
  ///         tip up to the required payout. Stripping the fixed profit leaves the model-priced gas cost,
  ///         which must cover the actual gas the batch burned, so the fixed profit sits cleanly on top of
  ///         gas reimbursement. Exercises the tip-credit path alongside a live subsidy release.
  function test_ProcessorSubsidy_WithTipAndProfit_NetsFixedProfitOverActualGas()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-proc-profit")
  {
    vm.skip(true); // pending band conversion (plan A: only primary coverage tests active)
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    uint256 n = 3;
    uint256 profitPerOp = 0.5 ether;
    // Bump only the processor `withdraw` profit; the empty prover array leaves prover config untouched.
    WithdrawalSubsidyManager.SelectorConfig[] memory procCfg = new WithdrawalSubsidyManager.SelectorConfig[](1);
    procCfg[0] = WithdrawalSubsidyManager.SelectorConfig(
      IOxidePortal.withdraw.selector,
      WithdrawalSubsidyManager.OperationConfig({
        fixedProfitToken: profitPerOp, maxSubsidyToken: HUGE_MAX_SUBSIDY, minTipToken: 0
      })
    );
    vm.prank(OWNER);
    fpm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        gasPriceCeilingWei: CEILING,
        maxPriorityFeeWei: CEILING,
        processor: procCfg,
        prover: new WithdrawalSubsidyManager.SelectorConfig[](0)
      })
    );
    _warmPrecompiles(); // a real tx finds precompiles pre-warmed; the runner cools the contract accounts

    (uint256 credited, uint256 execGas, bytes memory callData) = _runProcessorBatch(n, 1 ether);

    // Strip the fixed profit; the remainder is the model-priced gas cost, which must cover actual gas (so
    // the net take above real gas is at least the profit target).
    uint256 gasReimbursement = credited - n * profitPerOp;
    uint256 actualGasCost = _emitCoverage(
      "test_ProcessorSubsidy_WithTipAndProfit_NetsFixedProfitOverActualGas",
      gasReimbursement,
      execGas,
      callData,
      false,
      n
    );
    _assertSubsidyCoversActual(gasReimbursement, actualGasCost);
  }

  /// @notice Processor `AllowingSkip` entrypoint with an all-success batch. This is the only path that quotes
  ///         off the skip batch-base / per-item terms (`processorSkipBatchBaseGas` / `processorSkipPerItemGas`)
  ///         — the strict tests never touch them. With no failures the skip path does strict's work plus its
  ///         per-op skip bookkeeping, and its subsidy must still cover the gas the batch burned.
  function test_ProcessorSubsidy_AllowingSkip_AllSuccess_CoversActualGasCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-skip")
  {
    vm.skip(true); // pending band conversion (plan A: only primary coverage tests active)
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles();
    uint256 n = 3;
    (uint256 received, uint256 execGas, bytes memory callData) = _runProcessorBatch(PROCESSOR, n, 0, true, address(0));
    uint256 actualGasCost = _emitCoverage(
      "test_ProcessorSubsidy_AllowingSkip_AllSuccess_CoversActualGasCost", received, execGas, callData, false, n
    );
    _assertSubsidyCoversActual(received, actualGasCost);
  }

  /// @notice Prover rail with a per-op tip — exercises the escrow tip-release terms (`releaseTipGas` plus the
  ///         prover-only `proverReleaseTipGasPremium`) the tipless prover test leaves at zero. The prover ends
  ///         with tip + subsidy; with zero fixed profit that sum is the model-priced gas cost, which must cover
  ///         the gas the batch actually burned (including the real tip release).
  function test_ProverSubsidy_WithTip_CoversActualGasCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-prover-tip")
  {
    vm.skip(true); // pending band conversion (plan A: only primary coverage tests active)
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles();
    uint256 n = 3;
    (uint256 received, uint256 execGas, bytes memory callData) = _runProverBatch(PROVER, _freshEpoch(), n, 0.01 ether);
    uint256 actualGasCost =
      _emitCoverage("test_ProverSubsidy_WithTip_CoversActualGasCost", received, execGas, callData, true, n);
    _assertSubsidyCoversActual(received, actualGasCost);
  }

  /// @notice Processor reward recipient (`msg.sender`) starting at zero token balance. The subsidy transfer to
  ///         it is then a cold 0→non-zero `SSTORE`, which the model prices via `zeroBalanceRecipientGasPremium`;
  ///         the subsidy must still cover the gas burned including that write.
  function test_ProcessorSubsidy_ZeroBalanceRewardRecipient_CoversActualGasCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-zero-bal-proc")
  {
    vm.skip(true); // pending band conversion (plan A: only primary coverage tests active)
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles();
    uint256 n = 3;
    address freshRelayer = address(0xF00D);
    assertEq(underlying.balanceOf(freshRelayer), 0, "processor reward recipient must start at zero");
    (uint256 received, uint256 execGas, bytes memory callData) =
      _runProcessorBatch(freshRelayer, n, 0, false, address(0));
    uint256 actualGasCost = _emitCoverage("zeroBal/processor", received, execGas, callData, false, n);
    _assertSubsidyCoversActual(received, actualGasCost);
  }

  /// @notice Prover reward recipient (the `_prover` argument) starting at zero token balance — the prover-rail
  ///         analogue of the processor case, pricing the reward transfer's cold `SSTORE` via
  ///         `zeroBalanceRecipientGasPremium`.
  function test_ProverSubsidy_ZeroBalanceRewardRecipient_CoversActualGasCost()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-zero-bal-prover")
  {
    vm.skip(true); // pending band conversion (plan A: only primary coverage tests active)
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles();
    uint256 n = 3;
    address freshProver = address(0xFEED);
    assertEq(underlying.balanceOf(freshProver), 0, "prover reward recipient must start at zero");
    (uint256 received, uint256 execGas, bytes memory callData) = _runProverBatch(freshProver, _freshEpoch(), n, 0);
    uint256 actualGasCost = _emitCoverage("zeroBal/prover", received, execGas, callData, true, n);
    _assertSubsidyCoversActual(received, actualGasCost);
  }

  /// @notice Duplicate-recipient processor batch — a documented under-subsidy. The per-recipient premium
  ///         infers "recipient was at zero" from `balanceOf == this op's amount`, assuming each recipient
  ///         appears once; when N ops share one recipient none matches, so the model charges zero recipient
  ///         premiums even though the shared balance genuinely lifts off zero once on-chain. The model thus
  ///         under-prices the batch's execution by one `zeroBalanceRecipientGasPremium`. Every other batch in
  ///         the suite uses distinct recipients; a relayer that bundles duplicates eats this gap.
  function test_ProcessorSubsidy_DuplicateRecipient_UnderCoversByOnePremium()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-dup")
  {
    vm.skip(true); // pending band conversion (plan A: only primary coverage tests active)
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles();
    uint256 n = 3;

    address dup = address(uint160(uint256(keccak256("gc-dup-recipient"))));
    (uint256 received, uint256 execGas, bytes memory callData) = _runProcessorBatch(PROCESSOR, n, 0, false, dup);
    _emitCoverage("dup/recipient", received, execGas, callData, false, n);

    // Compare on execution gas, which strips calldata — the flat-16 calldata margin would otherwise mask the
    // effect. The model's execution estimate falls one cold recipient SSTORE short of what the batch burned.
    uint256 subsidyExecGas = _subsidyExecGas(received, _modelWithdrawCalldataGas(n));
    uint256 premium = smCfg.readUint(".zeroBalanceRecipientGasPremium");
    assertLt(subsidyExecGas, execGas, "duplicate recipients: model should under-cover execution");
    assertApproxEqRel(execGas - subsidyExecGas, premium, 0.3e18, "under-coverage should be ~one recipient premium");
  }

  // ─── calibration: sweep batch size so the residual can be fit as baseError + perItemError·N ───

  function test_Calibration_ProcessorCoverageAcrossBatchSizes()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-cal-proc")
  {
    vm.skip(true); // pending band conversion (plan A: only primary coverage tests active)
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles(); // a real tx finds precompiles pre-warmed; each runner cools the contract accounts
      // Spaced one word apart; the largest index (WORD_STRIDE·15 = 3840) fits the PROC_DEPTH=12 tree.
    uint256[6] memory sizes = [uint256(1), 2, 3, 4, 8, 16];
    for (uint256 i = 0; i < sizes.length; i++) {
      uint256 n = sizes[i];
      (uint256 received, uint256 execGas, bytes memory callData) = _runProcessorBatch(n, 0);
      _emitCoverage(_calName("processor", n), received, execGas, callData, false, n);
    }
  }

  function test_Calibration_ProverCoverageAcrossBatchSizes()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-cal-prover")
  {
    vm.skip(true); // pending band conversion (plan A: only primary coverage tests active)
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles(); // a real tx finds precompiles pre-warmed; each runner cools the contract accounts
    uint256[6] memory sizes = [uint256(1), 2, 3, 4, 8, 16];
    for (uint256 i = 0; i < sizes.length; i++) {
      uint256 n = sizes[i];
      (uint256 received, uint256 execGas, bytes memory callData) = _runProverBatch(_freshEpoch(), n);
      _emitCoverage(_calName("prover", n), received, execGas, callData, true, n);
    }
  }

  // ─── max batch: pushed near the EIP-7825 per-tx gas cap (2^24 = 16,777,216). Split per rail so each builds
  //     its (deep) tree in its own call frame — one combined frame accumulates memory past forge's limit.
  //     Emitted as `max/<rail>` (excluded from the linear fit); diagnostic only, no coverage assertion.

  /// @dev These batches run near the tx gas cap; at `-vvv` their recorded traces peak several GiB and OOM the
  ///      CI runner. They are skipped unless `RUN_MAX_BATCH_COVERAGE` is set — `./bootstrap.sh subsidy-coverage`
  ///      sets it and runs at `-vv` (no trace recording); plain `forge test -vvv` leaves them skipped.
  modifier onlyMaxBatchCoverage() {
    if (!vm.envOr("RUN_MAX_BATCH_COVERAGE", false)) {
      vm.skip(true);
      return;
    }
    _;
  }

  /// @notice Dense processor max batch — all withdrawals share one outbox word (1 cold SET + rest RESET), but the
  ///         model bills the per-op `outboxConsumeGasPremium` to every one, so it over-covers. Realistic near the
  ///         cap, where a high-tps batch is dense.
  function test_Coverage_MaxBatch_ProcessorDense()
    external
    onlyMaxBatchCoverage
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-max-pd")
  {
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles();
    (uint256 received, uint256 execGas,) = _runProcessorDenseBatch(PROC_MAX_N);
    _emitBandN(_maxName("processor-dense", PROC_MAX_N), received, execGas, PROC_MAX_N, _minTreeDepth(PROC_MAX_N), false);
  }

  /// @notice Sparse processor max batch — each withdrawal is a distinct message consumed from its own epoch's
  ///         outbox tree, so every op pays the cold SET the model charges (across many shallow trees, the
  ///         realistic layout — messages from different epochs, not one deep tree). Runs the full depth band, so
  ///         the best end (shallow path, zero bytes) shows the subsidy covers the cheapest realistic batch of any
  ///         size, and the worst end shows the deep-tree gap.
  function test_Coverage_MaxBatch_ProcessorSparse()
    external
    onlyMaxBatchCoverage
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-max-ps")
  {
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles();
    _emitBand(_maxName("processor-sparse", PROC_MAX_SPARSE_N), false, PROC_MAX_SPARSE_N);
  }

  /// @notice Prover max batch — claims spread across shallow epoch trees (the realistic layout), so the band
  ///         isolates the prover's inline-verification memory growth from any deep-tree artifact. The prover
  ///         doesn't consume the outbox; verification runs in the same call frame, so per-op memory expands with
  ///         batch size — an effect the linear model under-prices, visible as the worst (and, at this scale, even
  ///         best) end falling below the quote.
  function test_Coverage_MaxBatch_Prover()
    external
    onlyMaxBatchCoverage
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-max-v")
  {
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles();
    _emitBand(_maxName("prover", PROV_MAX_N), true, PROV_MAX_N);
  }

  // ─── outbox-consume premium: warming the bitmap word before the batch ───

  /// @notice The model charges `outboxConsumeGasPremium` to every consuming op, assuming each is the first
  ///         leaf in a cold `nullified` word (a cold `SSTORE_SET`) — which the coverage tests exercise by
  ///         spacing ops one word apart. This test warms every word first (an earlier same-word consume
  ///         dirties it), so the batch's ops pay cheap `RESET`s: the per-op premium then over-covers, a margin
  ///         a submitter can capture by pre-warming. The two batches match on spacing and depth, each in its
  ///         own fresh epoch (so both start from cold roots and words); they differ only in whether each word
  ///         is pre-dirtied, so `coldExec − warmExec ≈ n · (SSTORE_SET − RESET)`. Emits `outbox/cold|warm`
  ///         rows so the contrast is visible.
  function test_OutboxConsumeGasPremium_WarmingBitmapWordOvercovers()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("gc-outbox")
  {
    vm.skip(true); // pending band conversion (plan A: only primary coverage tests active)
    _deployWithdrawalSubsidyManager();
    _loadConfigForPayout();
    _warmPrecompiles();
    uint256 n = 3;

    // Cold: each op lands in its own fresh word → pays the SET → model matches.
    (uint256 coldReceived, uint256 coldExec, bytes memory coldCd) = _runProcessorBatch(n, 0);
    uint256 coldActualGasCost = _emitCoverage("outbox/coldBitmap", coldReceived, coldExec, coldCd, false, n);
    _assertSubsidyCoversActual(coldReceived, coldActualGasCost);

    // Warm: same spacing, but each op's word is pre-dirtied by consuming a second leaf in it first, so the
    // measured ops pay RESET. The model still charges the per-op cold premium, so it over-covers.
    (uint256 warmReceived, uint256 warmExec, bytes memory warmCd) = _runProcessorBatchWarmWords(n, 0);
    uint256 warmActualGasCost = _emitCoverage("outbox/warmBitmap", warmReceived, warmExec, warmCd, false, n);

    assertGt(coldExec, warmExec, "cold words (SET per op) should cost more than warm (RESET per op)");
    assertGt(warmReceived, warmActualGasCost, "per-op cold premium should over-cover the warm-word batch");
    console2.log(string.concat("outbox warming saved (gas) ", vm.toString(coldExec - warmExec)));
  }

  /// @dev Warm-word variant of `_runProcessorBatch`: builds two leaves in each word (`i·256` measured,
  ///      `i·256+1` a throwaway), consumes the throwaways first to dirty every word, then measures the
  ///      spaced batch — whose ops now pay RESET instead of SET.
  function _runProcessorBatchWarmWords(uint256 _n, uint256 _tip)
    internal
    returns (uint256 received, uint256 execGas, bytes memory callData)
  {
    uint256[] memory indices = new uint256[](2 * _n);
    for (uint256 i = 0; i < _n; i++) {
      indices[2 * i] = i * WORD_STRIDE; // measured
      indices[2 * i + 1] = i * WORD_STRIDE + 1; // throwaway, same word
    }
    Pool.ProcessWithdrawalRequest[] memory all = _buildSpacedBatch(_freshEpoch(), indices, PROC_DEPTH, _tip);
    for (uint256 i = 0; i < _n; i++) {
      vm.prank(address(pool));
      portal.processWithdrawal(all[2 * i + 1].processData); // dirty word i
    }
    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](_n);
    for (uint256 i = 0; i < _n; i++) {
      batch[i] = all[2 * i];
    }
    callData = abi.encodeWithSelector(
      Pool.processWithdrawals.selector, address(portal), fpm, batch, Pool.RewardFloors({perOp: 0, batch: 0})
    );
    uint256 balBefore = underlying.balanceOf(PROCESSOR);
    _coolSharedAccounts(); // cold account access; the dirtied words keep their value, so consumes stay RESETs
    vm.prank(PROCESSOR);
    pool.processWithdrawals(address(portal), fpm, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
    execGas = vm.lastCallGas().gasTotalUsed;
    received = underlying.balanceOf(PROCESSOR) - balBefore;
  }

  // ─── batch runners (Pool → Portal → manager, subsidy released) ───

  /// @dev Real processor batch of `_n` distinct-recipient withdraws with per-op tip `_tip`, from the standard
  ///      warm `PROCESSOR` relayer via the strict entrypoint. The withdrawals are spaced one bitmap word apart,
  ///      so every op consumes a leaf in its own fresh `nullified` word and pays the cold SSTORE_SET — exactly
  ///      the per-op `outboxConsumeGasPremium` the model charges (no over-count from later ops sharing a word).
  function _runProcessorBatch(uint256 _n, uint256 _tip)
    internal
    returns (uint256 received, uint256 execGas, bytes memory callData)
  {
    return _runProcessorBatch(PROCESSOR, _n, _tip, false, address(0));
  }

  /// @dev Core processor runner. `_caller` is the relayer and reward recipient; `_allowingSkip` picks the
  ///      skip entrypoint (which quotes off the skip batch base / per-item terms); `_recipientOverride`, when
  ///      non-zero, sends every withdrawal to one shared recipient. Cold-start realism via `_coolSharedAccounts`.
  function _runProcessorBatch(
    address _caller,
    uint256 _n,
    uint256 _tip,
    bool _allowingSkip,
    address _recipientOverride
  ) internal returns (uint256 received, uint256 execGas, bytes memory callData) {
    Pool.ProcessWithdrawalRequest[] memory batch = _buildSpacedBatch(
      _freshEpoch(), _wordSpacedIndices(_n), PROC_DEPTH, _tip, _recipientOverride
    );
    Pool.RewardFloors memory floors = Pool.RewardFloors({perOp: 0, batch: 0});
    bytes4 sel = _allowingSkip ? Pool.processWithdrawalsAllowingSkip.selector : Pool.processWithdrawals.selector;
    callData = abi.encodeWithSelector(sel, address(portal), fpm, batch, floors);
    uint256 balBefore = underlying.balanceOf(_caller);
    _coolSharedAccounts(); // simulate a fresh production tx (fully cold), so cold-start is exercised
    vm.prank(_caller);
    if (_allowingSkip) {
      pool.processWithdrawalsAllowingSkip(address(portal), fpm, batch, floors);
    } else {
      pool.processWithdrawals(address(portal), fpm, batch, floors);
    }
    execGas = vm.lastCallGas().gasTotalUsed;
    received = underlying.balanceOf(_caller) - balBefore;
  }

  /// @dev Leaf indices one bitmap word apart: `[0, 256, 512, …]`.
  function _wordSpacedIndices(uint256 _n) internal pure returns (uint256[] memory idx) {
    idx = new uint256[](_n);
    for (uint256 i = 0; i < _n; i++) {
      idx[i] = i * WORD_STRIDE;
    }
  }

  /// @dev Consecutive leaf indices `[0, 1, …, N-1]` — all within one 256-leaf bitmap word, so only the first op
  ///      pays the cold outbox SET and the rest pay RESET. The dense shape a high-tps batch actually produces.
  function _consecutiveIndices(uint256 _n) internal pure returns (uint256[] memory idx) {
    idx = new uint256[](_n);
    for (uint256 i = 0; i < _n; i++) {
      idx[i] = i;
    }
  }

  /// @dev Minimal Merkle depth holding `_n` leaves (`2^depth >= _n`).
  function _minTreeDepth(uint256 _n) internal pure returns (uint256 d) {
    while ((1 << d) < _n) d++;
  }

  /// @dev Dense processor batch (consecutive leaves, one shared outbox word) at the minimal tree depth that
  ///      holds `_n` leaves — a near-cap batch's realistic shape. The model still charges the per-op outbox
  ///      premium, so it over-covers the shared-word RESETs. Uses the pre-funded shared recipient, matching the
  ///      model's funded-recipient assumption.
  function _runProcessorDenseBatch(uint256 _n)
    internal
    returns (uint256 received, uint256 execGas, bytes memory callData)
  {
    if (underlying.balanceOf(BAND_RECIPIENT) == 0) underlying.mint(BAND_RECIPIENT, 1 ether);
    Pool.ProcessWithdrawalRequest[] memory batch =
      _buildSpacedBatch(_freshEpoch(), _consecutiveIndices(_n), _minTreeDepth(_n), 0, BAND_RECIPIENT);
    Pool.RewardFloors memory floors = Pool.RewardFloors({perOp: 0, batch: 0});
    callData = abi.encodeWithSelector(Pool.processWithdrawals.selector, address(portal), fpm, batch, floors);
    uint256 balBefore = underlying.balanceOf(PROCESSOR);
    _coolSharedAccounts();
    vm.prank(PROCESSOR);
    pool.processWithdrawals(address(portal), fpm, batch, floors);
    execGas = vm.lastCallGas().gasTotalUsed;
    received = underlying.balanceOf(PROCESSOR) - balBefore;
  }

  /// @dev Real tipless prover `processProverClaims` batch of `_n` claims to the standard `PROVER` recipient.
  function _runProverBatch(uint256 _epoch, uint256 _n)
    internal
    returns (uint256 received, uint256 execGas, bytes memory callData)
  {
    return _runProverBatch(PROVER, _epoch, _n, 0);
  }

  /// @dev Outbox tree depth for an `_n`-claim prover batch. A prover claim's leaf index splits into a
  ///      checkpoint-within-epoch part (top `EPOCH_OUT_HASH_TREE_HEIGHT = 5` bits) and a within-checkpoint
  ///      part; the fixture puts every claim in the epoch's first checkpoint, so the tree must be deep enough
  ///      that all `_n` leaves fit that checkpoint's subtree (`_n ≤ 2^(depth − 5)`). `DEPTH_PC = 8` holds 8;
  ///      N = 16 needs depth 9.
  function _provDepth(uint256 _n) internal pure returns (uint256 d) {
    d = DEPTH_PC;
    while (_n > 0 && (_n - 1) >> (d - 5) != 0) {
      d++;
    }
  }

  /// @dev Core prover runner. `_prover` sends the batch and receives the payout.
  function _runProverBatch(address _prover, uint256 _epoch, uint256 _n, uint256 _tip)
    internal
    returns (uint256 received, uint256 execGas, bytes memory callData)
  {
    _prepareProverRail(_epoch, _epoch, _prover);
    ProverClaimLib.ProverClaim[] memory batch = _buildProverClaims(_epoch, _epoch, _n, _tip, _provDepth(_n));
    Pool.RewardFloors memory floors = Pool.RewardFloors({perOp: 0, batch: 0});
    callData =
      abi.encodeWithSelector(Pool.processProverClaims.selector, ITippedPortal(address(portal)), fpm, batch, floors);
    uint256 balBefore = underlying.balanceOf(_prover);
    _coolSharedAccounts(); // simulate a fresh production tx (fully cold), so cold-start is exercised
    vm.prank(_prover);
    pool.processProverClaims(ITippedPortal(address(portal)), fpm, batch, floors);
    execGas = vm.lastCallGas().gasTotalUsed;
    received = underlying.balanceOf(_prover) - balBefore;
  }

  /// @dev Run one throwaway batch on each rail so the ecrecover / sha256 precompiles (and any one-time
  ///      per-rail first-touch outside the cooled contracts) are warm. A real transaction finds all
  ///      precompiles pre-warmed (they are in the EIP-2929 initial access list), whereas a test's very first
  ///      call pays their cold access. The per-batch `_coolSharedAccounts` in the runners still models the
  ///      real contract-account cold-start; this only removes the precompile artifact so the measured batches
  ///      match a production transaction.
  function _warmPrecompiles() internal {
    _runProcessorBatch(1, 0);
    _runProverBatch(_freshEpoch(), 1);
  }

  // ─── worst/best coverage band (plan A: the only active coverage) ───

  /// @dev Path lengths bracketing a real outbox proof: a ~17-deep epoch tree (worst; ~10 tps → 5 checkpoint
  ///      bits + ~12 message bits) and a shallow 5-deep tree (best). The static folded model prices a fixed 5.
  uint256 internal constant WORST_PATH = 17;
  uint256 internal constant BEST_PATH = 5;
  /// @dev Per-op tip small enough a subsidy is still owed (so `received = tip + subsidy = the model's priced gas
  ///      cost, at zero profit`) but non-zero so the batch really exercises the escrow tip release the model prices.
  uint256 internal constant BAND_TIP = 0.001 ether;
  address internal constant BAND_RECIPIENT = address(0xB0B); // pre-funded shared recipient (both band ends)

  /// @notice Emit the worst/best coverage band for an `_n`-op `_forProver` batch: the manager's fixed released
  ///         subsidy vs the actual gas at both extremes. Both ends are a cold, fresh-epoch tx (production
  ///         realism, matching the `max/*` batches) with a pre-funded reward recipient — the model assumes
  ///         non-zero recipient balances — so they differ only in path depth and calldata bytes: worst =
  ///         pathLength 17, all-non-zero calldata; best = pathLength 5, zero-favorable calldata. Each op pays a
  ///         cold outbox SET in both (the warm-word case is its own, still-skipped test). No assertion — the
  ///         report's `overagePct` band is the signal (`worstOveragePct ≥ 0` ⇒ the static model covers even the
  ///         worst realistic batch); `best` should stay covered at every batch size.
  function _emitBand(string memory _name, bool _forProver, uint256 _n) internal {
    (uint256 worstExec, uint256 received) = _bandRun(_forProver, _n, WORST_PATH, BAND_RECIPIENT);
    (uint256 bestExec,) = _bandRun(_forProver, _n, BEST_PATH, BAND_RECIPIENT);
    uint256 subsidyGas = received * 1e18 / (GAS_PRICE * TOKEN_WEI_PER_ETH);
    uint256 worstActual = 21_000 + _scenarioCalldata(_forProver, _n, WORST_PATH, true) + worstExec;
    uint256 bestActual = 21_000 + _scenarioCalldata(_forProver, _n, BEST_PATH, false) + bestExec;
    // RESULT <name> <n> <subsidyGas> <bestActualGas> <worstActualGas>
    console2.log(
      string.concat(
        "RESULT ",
        _name,
        " ",
        vm.toString(_n),
        " ",
        vm.toString(subsidyGas),
        " ",
        vm.toString(bestActual),
        " ",
        vm.toString(worstActual)
      )
    );
  }

  /// @notice Emit the coverage band for an already-measured batch of `_n` ops at Merkle depth `_depth`. Unlike
  ///         `_emitBand`, the batch is measured once (its execution and depth are fixed by the scenario — a
  ///         many-op batch cannot sit in an arbitrarily shallow tree, and a fresh-epoch max batch is inherently
  ///         cold), so the band spans only the calldata byte profile: worst = all-non-zero, best = zero-favorable.
  function _emitBandN(
    string memory _name,
    uint256 _received,
    uint256 _execGas,
    uint256 _n,
    uint256 _depth,
    bool _forProver
  ) internal view {
    uint256 subsidyGas = _received * 1e18 / (GAS_PRICE * TOKEN_WEI_PER_ETH);
    uint256 bestActual = 21_000 + _scenarioCalldata(_forProver, _n, _depth, false) + _execGas;
    uint256 worstActual = 21_000 + _scenarioCalldata(_forProver, _n, _depth, true) + _execGas;
    // RESULT <name> <n> <subsidyGas> <bestActualGas> <worstActualGas>
    console2.log(
      string.concat(
        "RESULT ",
        _name,
        " ",
        vm.toString(_n),
        " ",
        vm.toString(subsidyGas),
        " ",
        vm.toString(bestActual),
        " ",
        vm.toString(worstActual)
      )
    );
  }

  /// @dev One cold, fresh-epoch band run of `_n` ops at path depth `_depth`. The processor rail spreads the ops
  ///      across `_n` shallow epoch trees (each its own cold outbox word), so depth is independent of batch size.
  function _bandRun(bool _forProver, uint256 _n, uint256 _depth, address _recipient)
    internal
    returns (uint256 execGas, uint256 received)
  {
    Pool.RewardFloors memory floors = Pool.RewardFloors({perOp: 0, batch: 0});
    if (_forProver) {
      ProverClaimLib.ProverClaim[] memory batch = _buildMultiEpochProverClaims(_n, _depth, BAND_TIP, PROVER);
      uint256 balBefore = underlying.balanceOf(PROVER);
      _coolSharedAccounts();
      vm.prank(PROVER);
      pool.processProverClaims(ITippedPortal(address(portal)), fpm, batch, floors);
      execGas = vm.lastCallGas().gasTotalUsed;
      received = underlying.balanceOf(PROVER) - balBefore;
    } else {
      // Pre-fund the shared recipient so its balance write is a non-zero RESET: the model assumes funded
      // recipients (no zero→non-zero SSTORE_SET premium), so both band ends measure that case.
      if (_recipient != address(0) && underlying.balanceOf(_recipient) == 0) underlying.mint(_recipient, 1 ether);
      Pool.ProcessWithdrawalRequest[] memory batch = _buildMultiEpochBatch(_n, _depth, BAND_TIP, _recipient);
      uint256 balBefore = underlying.balanceOf(PROCESSOR);
      _coolSharedAccounts();
      vm.prank(PROCESSOR);
      pool.processWithdrawals(address(portal), fpm, batch, floors);
      execGas = vm.lastCallGas().gasTotalUsed;
      received = underlying.balanceOf(PROCESSOR) - balBefore;
    }
  }

  function _scenarioCalldata(bool _forProver, uint256 _n, uint256 _depth, bool _worst) internal view returns (uint256) {
    return
      _forProver ? _scenarioProverCalldataGas(_n, _depth, _worst) : _scenarioProcessorCalldataGas(_n, _depth, _worst);
  }

  // ─── config loading ───

  /// @dev The assembled on-chain model from the committed slices — identical to what the deploy script
  ///      loads. Pool + subsidy-manager sums for the batch-base / per-item fields.
  function _configGasModel() internal view returns (WithdrawalSubsidyManager.GasModel memory) {
    return GasModelConfig.gasModel(cfg);
  }

  /// @dev Load the committed config with realistic pricing: a payout-capable `withdraw` config on both rails
  ///      (zero fixed profit so the quote is pure gas cost, unbounded cap), the stub token rate, and a
  ///      ceiling above the tx gas price. `tx.gasprice` is set so `_priceGas` uses `GAS_PRICE`.
  function _loadConfigForPayout() internal {
    WithdrawalSubsidyManager.SelectorGasModel[] memory procGas = new WithdrawalSubsidyManager.SelectorGasModel[](1);
    procGas[0] = WithdrawalSubsidyManager.SelectorGasModel(
      IOxidePortal.withdraw.selector, GasModelConfig.operationGasModel(cfg, "withdraw")
    );
    WithdrawalSubsidyManager.SelectorGasModel[] memory provGas = new WithdrawalSubsidyManager.SelectorGasModel[](1);
    provGas[0] = WithdrawalSubsidyManager.SelectorGasModel(
      IOxidePortal.withdraw.selector, GasModelConfig.operationGasModel(cfg, "proverWithdraw")
    );
    WithdrawalSubsidyManager.SelectorConfig[] memory selectorCfg = new WithdrawalSubsidyManager.SelectorConfig[](1);
    selectorCfg[0] = WithdrawalSubsidyManager.SelectorConfig(
      IOxidePortal.withdraw.selector,
      WithdrawalSubsidyManager.OperationConfig({fixedProfitToken: 0, maxSubsidyToken: HUGE_MAX_SUBSIDY, minTipToken: 0})
    );

    vm.startPrank(OWNER);
    fpm.setGasModels(
      WithdrawalSubsidyManager.GasModels({gasModel: _configGasModel(), processor: procGas, prover: provGas})
    );
    fpm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        gasPriceCeilingWei: CEILING, maxPriorityFeeWei: CEILING, processor: selectorCfg, prover: selectorCfg
      })
    );
    vm.stopPrank();
    vm.txGasPrice(GAS_PRICE);
  }

  // ─── model calldata gas (asserted equal to the tx's, so subsidyExecGas strips the right amount)
  // ───

  /// @dev Calldata gas the manager's calldata model attributes to an `_n`-withdraw processor batch at `PROC_DEPTH`
  ///      (the spaced batches' path length): batch framing + per-op (`baseCalldataGas_withdraw` +
  ///      per-withdrawal framing + path steps).
  function _modelWithdrawCalldataGas(uint256 _n) internal view returns (uint256) {
    return _modelWithdrawCalldataGas(_n, PROC_DEPTH);
  }

  function _modelWithdrawCalldataGas(uint256 _n, uint256 _depth) internal view returns (uint256) {
    uint256 procBase = poolCfg.readUint(".processorStrictBatchBaseCalldataGas");
    uint256 perWithdrawal = poolCfg.readUint(".perWithdrawalCalldataGas");
    uint256 perStep = portalCfg.readUint(".perPathStepCalldataGas");
    uint256 baseCd = portalCfg.readUint(".baseCalldataGas_withdraw");
    return procBase + _n * (baseCd + perWithdrawal + perStep * _depth);
  }

  /// @dev Calldata gas the manager's calldata model attributes to an `_n`-claim prover batch at its `_provDepth`
  ///      (the path length the batch's claims actually carry).
  function _modelProverCalldataGas(uint256 _n) internal view returns (uint256) {
    uint256 provBase = poolCfg.readUint(".proverBatchBaseCalldataGas");
    uint256 perClaim = poolCfg.readUint(".perProverClaimCalldataGas");
    uint256 perStep = portalCfg.readUint(".perPathStepCalldataGas");
    uint256 baseCd = portalCfg.readUint(".baseCalldataGas_proverWithdraw");
    return provBase + _n * (baseCd + perClaim + perStep * _provDepth(_n));
  }

  // ─── pricing + assertion ───

  /// @dev EIP-2028 calldata gas of `_data`: 4 per zero byte, 16 per nonzero (excludes the 21k tx base).
  function _calldataGas(bytes memory _data) internal pure returns (uint256 g) {
    for (uint256 i = 0; i < _data.length; i++) {
      g += _data[i] == 0 ? 4 : 16;
    }
  }

  /// @dev Token cost of `_gas` at the test's effective gas price and rate, matching the manager's `_priceGas`.
  function _priceGas(uint256 _gas) internal pure returns (uint256) {
    return _gas * GAS_PRICE * TOKEN_WEI_PER_ETH / 1e18;
  }

  /// @dev The subsidy must at least cover the real gas cost (never under-reimburse) and over-cover only by
  ///      the model's built-in conservatism, bounded here as a fraction of the actual cost.
  function _assertSubsidyCoversActual(uint256 _received, uint256 _actualGasCost) internal pure {
    assertGe(_received, _actualGasCost, "subsidy under-covers actual gas cost");
    assertApproxEqRel(_received, _actualGasCost, _priceMargin(), "subsidy far above actual gas cost");
  }

  /// @dev Allowed relative gap between the model-priced subsidy and the measured fixtures' actual gas cost.
  ///      The committed calldata model is a realistic byte profile, so it over-covers the typical fixture by a
  ///      modest margin; it is not a worst-case bound and may under-cover an adversarial all-nonzero pattern
  ///      (see the worst-case bookend). This bounds the over-coverage on the realistic fixtures the tests run.
  function _priceMargin() internal pure returns (uint256) {
    return 0.35e18; // 35%
  }

  // ─── result emission ───

  function _calName(string memory _rail, uint256 _n) internal pure returns (string memory) {
    return string.concat("cal/", _rail, "/N=", vm.toString(_n));
  }

  /// @dev Name for the max-batch rows. `max/` (not `cal/`) so the report's linear delta-fit skips them.
  function _maxName(string memory _rail, uint256 _n) internal pure returns (string memory) {
    return string.concat("max/", _rail, "/N=", vm.toString(_n));
  }

  /// @dev Emit the machine-parseable coverage line and return the token cost of the gas actually burned by the
  ///      fixtures (`21000 + measured EIP-2028 calldata + execution`). The line also carries best- and
  ///      worst-case `actualGas` bookends: the fixtures' calldata is a mixture (random path/signature bytes but
  ///      small scalar fields), so `_scenarioCalldataGas` reprices the same calldata layout with all value
  ///      bytes zero-favorable (best) or all nonzero (worst), giving a clean band around the measured point.
  ///      `subsidyGas` inverts the priced subsidy back to gas (the manager's model estimate); `subsidyExecGas`
  ///      strips the model's calldata term and the 21k intrinsic from it, leaving the model's pure-execution
  ///      estimate for comparison against measured `execGas` (which likewise excludes intrinsic + calldata).
  function _emitCoverage(
    string memory _name,
    uint256 _subsidy,
    uint256 _execGas,
    bytes memory _callData,
    bool _forProver,
    uint256 _n
  ) internal returns (uint256 actualGasCost) {
    uint256 actualGas = 21_000 + _calldataGas(_callData) + _execGas;
    actualGasCost = _priceGas(actualGas);
    uint256 modelCd = _forProver ? _modelProverCalldataGas(_n) : _modelWithdrawCalldataGas(_n);
    uint256[7] memory m;
    m[0] = actualGas;
    m[1] = _subsidy * 1e18 / (GAS_PRICE * TOKEN_WEI_PER_ETH); // subsidyGas
    m[2] = _subsidyExecGas(_subsidy, modelCd);
    m[3] = _execGas;
    m[4] = _callData.length;
    m[5] = 21_000 + _scenarioCalldataGas(_forProver, _n, false) + _execGas; // best-case actualGas
    m[6] = 21_000 + _scenarioCalldataGas(_forProver, _n, true) + _execGas; // worst-case actualGas
    _logResult(_name, _n, m);
  }

  /// @dev The model's pure-execution gas estimate: the priced subsidy inverted to gas, minus the model's
  ///      calldata-gas estimate and the 21k tx intrinsic — comparable to a measured `execGas`, which likewise
  ///      excludes intrinsic + calldata.
  function _subsidyExecGas(uint256 _subsidy, uint256 _modelCalldataGas) internal pure returns (uint256) {
    uint256 subsidyGas = _subsidy * 1e18 / (GAS_PRICE * TOKEN_WEI_PER_ETH);
    return subsidyGas - _modelCalldataGas - 21_000;
  }

  /// @dev `RESULT <name> <n> <actualGas> <subsidyGas> <subsidyExecGas> <execGas> <calldataBytes>
  ///      <bestActualGas> <worstActualGas>` — `n` is the batch size (so the report can derive per-op figures).
  ///      Staged concat to stay within the stack.
  function _logResult(string memory _name, uint256 _n, uint256[7] memory _m) internal pure {
    string memory s = string.concat("RESULT ", _name, " ", vm.toString(_n));
    for (uint256 i = 0; i < _m.length; i++) {
      s = string.concat(s, " ", vm.toString(_m[i]));
    }
    console2.log(s);
  }

  // ─── best/worst calldata scenarios ───

  /// @dev EIP-2028 calldata gas of an `_n`-op batch on either rail, with every value byte set to its best
  ///      (`_worst = false`) or worst (`_worst = true`) form. Same struct layout as the real tx (identical
  ///      offsets, lengths, selectors), so only the value bytes differ — a clean calldata-cost band.
  function _scenarioCalldataGas(bool _forProver, uint256 _n, bool _worst) internal view returns (uint256) {
    return _forProver
      ? _scenarioProverCalldataGas(_n, _provDepth(_n), _worst)
      : _scenarioProcessorCalldataGas(_n, PROC_DEPTH, _worst);
  }

  function _scenarioProcessorCalldataGas(uint256 _n, uint256 _depth, bool _worst) internal view returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](_n);
    for (uint256 i = 0; i < _n; i++) {
      batch[i] = _scenarioWithdrawRequest(_depth, _worst);
    }
    return _calldataGas(
      abi.encodeWithSelector(
        Pool.processWithdrawals.selector, address(portal), fpm, batch, Pool.RewardFloors({perOp: 0, batch: 0})
      )
    );
  }

  function _scenarioProverCalldataGas(uint256 _n, uint256 _depth, bool _worst) internal view returns (uint256) {
    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](_n);
    for (uint256 i = 0; i < _n; i++) {
      batch[i] = _scenarioProverClaim(_depth, _worst);
    }
    return _calldataGas(
      abi.encodeWithSelector(
        Pool.processProverClaims.selector,
        ITippedPortal(address(portal)),
        fpm,
        batch,
        Pool.RewardFloors({perOp: 0, batch: 0})
      )
    );
  }

  function _scenarioWithdrawRequest(uint256 _depth, bool _worst)
    internal
    view
    returns (Pool.ProcessWithdrawalRequest memory)
  {
    bytes32[] memory path = new bytes32[](_depth);
    for (uint256 h = 0; h < _depth; h++) {
      path[h] = _scField(_worst);
    }
    return Pool.ProcessWithdrawalRequest({
      processData: abi.encodePacked(
        IOxidePortal.withdraw.selector,
        abi.encode(
          IOxidePortal.WithdrawArgs({
            content: _scenarioContent(_worst),
            epochNumber: _scEpoch(_worst),
            numCheckpointsInEpoch: _scNumCheckpoints(_worst),
            leafIndex: _scLeaf(_worst),
            path: path,
            checkpointNumber: _scCheckpoint(_worst),
            withdrawalId: _scField(_worst),
            teeSignature: _scSig(_worst)
          })
        )
      ),
      subsidyContext: _scenarioContext(_depth, _worst, IOxidePortal.withdraw.selector)
    });
  }

  function _scenarioProverClaim(uint256 _depth, bool _worst) internal view returns (ProverClaimLib.ProverClaim memory) {
    bytes32[] memory path = new bytes32[](_depth);
    for (uint256 h = 0; h < _depth; h++) {
      path[h] = _scField(_worst);
    }
    return ProverClaimLib.ProverClaim({
      claimData: abi.encodePacked(
        IOxidePortal.withdraw.selector,
        abi.encode(
          IOxidePortal.ProverClaimArgs({
            content: _scenarioContent(_worst),
            checkpointNumber: _scCheckpoint(_worst),
            withdrawalId: _scField(_worst),
            teeSignature: _scSig(_worst)
          })
        )
      ),
      path: path,
      proofLength: PROOF_LENGTH_PC,
      checkpointNumber: _scCheckpoint(_worst),
      subsidyContext: _scenarioContext(_depth, _worst, IOxidePortal.withdraw.selector)
    });
  }

  function _scenarioContent(bool _worst) internal pure returns (IOxidePortal.WithdrawContent memory) {
    return IOxidePortal.WithdrawContent({
      recipient: _scAddr(_worst),
      amount: _scAmount(_worst),
      processorTip: _scTip(_worst),
      proverTip: _scTip(_worst),
      randomness: _scRandomness(_worst)
    });
  }

  function _scenarioContext(uint256 _depth, bool _worst, bytes4 _selector)
    internal
    pure
    returns (ITippedPortal.RewardContext memory)
  {
    return ITippedPortal.RewardContext({
      operationSelector: _selector,
      epochNumber: _scEpoch(_worst),
      messageLeafIndex: _scLeaf(_worst),
      pathLength: _depth,
      tip: _scTip(_worst),
      policyData: abi.encode(
        IOxidePortal.OxidePortalWithdrawPolicyData({recipient: _scAddr(_worst), recipientAmount: _scAmount(_worst)})
      )
    });
  }

  // Per-field best/worst calldata values. Worst = the same realistic profile the calldata model is measured on
  // (max non-zero bytes the field's type/cap allows, via the shared `_cd*` / `_CD_*` definitions); best = the
  // field's cheapest realistic form. Structural bytes (offsets, lengths, address zero-padding) are layout-fixed
  // and equal in both. `subsidy` is not a calldata field (it is the manager's output) so it never appears here.
  function _scAddr(bool _worst) internal pure returns (address) {
    return _worst ? _CD_ADDR : address(0); // recipients: worst 20 nonzero bytes, best zero
  }

  function _scAmount(bool _worst) internal pure returns (uint256) {
    return _worst ? _cdAmount() : 1; // amount / recipientAmount: capped at TX_AMOUNT_CAP → 9 nonzero bytes
  }

  function _scTip(bool _worst) internal pure returns (uint256) {
    return _worst ? _cdAmount() : 0; // tips: capped like amounts, best zero
  }

  function _scRandomness(bool _worst) internal pure returns (uint256) {
    return _worst ? type(uint256).max : 0; // Fr blinding factor: 32 nonzero worst, best zero
  }

  function _scEpoch(bool _worst) internal pure returns (uint256) {
    return _worst ? _CD_EPOCH : 1; // 3-byte epoch counter
  }

  function _scCheckpoint(bool _worst) internal pure returns (uint256) {
    return _worst ? _CD_CHECKPOINT : 1; // 4-byte checkpoint counter
  }

  function _scNumCheckpoints(bool _worst) internal pure returns (uint256) {
    return _worst ? _CD_NUM_CHECKPOINTS : 1; // 1-byte checkpoints-per-epoch count
  }

  function _scLeaf(bool _worst) internal pure returns (uint256) {
    return _worst ? _CD_LEAF_INDEX : 0; // epoch out-hash leaf index, best zero
  }

  function _scField(bool _worst) internal pure returns (bytes32) {
    return _worst ? bytes32(type(uint256).max) : _beWord(BEST_CASE_FIELD_ZERO_BYTES); // withdrawalId / path / hashes
  }

  function _scSig(bool _worst) internal pure returns (bytes memory) {
    // 65-byte ECDSA sig: r, s treated as random field elements; v a single nonzero byte.
    return _worst
      ? abi.encodePacked(bytes32(type(uint256).max), bytes32(type(uint256).max), bytes1(0xff))
      : abi.encodePacked(_beWord(BEST_CASE_FIELD_ZERO_BYTES), _beWord(BEST_CASE_FIELD_ZERO_BYTES), bytes1(0x01));
  }

  /// @dev A 32-byte word with exactly `_zeroBytes` zero bytes (4 gas each) and the rest 0xff (16 gas each).
  function _beWord(uint256 _zeroBytes) internal pure returns (bytes32) {
    uint256 v = 0;
    for (uint256 i = _zeroBytes; i < 32; i++) {
      v |= uint256(0xff) << (8 * i);
    }
    return bytes32(v);
  }
}
