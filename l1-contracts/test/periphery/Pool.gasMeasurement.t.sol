// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

import {ProverClaimBase} from "@test/periphery/ProverClaimBase.t.sol";
import {EchoSubsidyManager} from "@test/fixtures/EchoSubsidyManager.sol";

/// @notice Coverage for the gas the Pool measures and hands the subsidy manager. `EchoSubsidyManager` returns
///         one of the Pool's own inputs as the quote, so the Pool's return values carry it back to the test.
contract PoolGasMeasurementTest is ProverClaimBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT_A = address(0xA1);
  address internal constant RECIPIENT_B = address(0xB2);
  address internal constant RECIPIENT_C = address(0xC3);

  /// @dev Gas the Pool spends after it stops measuring: the quote call, both releases, and the event. The
  ///      measured value must land inside this much of the whole call.
  uint256 internal constant TAIL_ALLOWANCE = 120_000;

  IWithdrawalSubsidyManager internal echoGas;
  IWithdrawalSubsidyManager internal echoCount;
  IWithdrawalSubsidyManager internal echoZero;

  function setUp() public virtual override {
    super.setUp();
    echoGas = IWithdrawalSubsidyManager(address(new EchoSubsidyManager(EchoSubsidyManager.Mode.MeasuredGas)));
    echoCount = IWithdrawalSubsidyManager(address(new EchoSubsidyManager(EchoSubsidyManager.Mode.Count)));
    echoZero = IWithdrawalSubsidyManager(address(new EchoSubsidyManager(EchoSubsidyManager.Mode.Zero)));
    // Echoed quotes are gas counts, so a small float covers every release these tests trigger.
    underlying.mint(address(echoGas), 1 ether);
    underlying.mint(address(echoCount), 1 ether);
  }

  // ─── withdrawals ───

  function test_GivenBatch_ThenMeasuredGasIsTheBatchExecutionMinusTheTail()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-batch")
  {
    Pool.ProcessWithdrawalRequest[] memory batch = _threeWithdrawals();
    underlying.mint(address(portal), 300 ether);

    vm.prank(PROCESSOR);
    uint256 before = gasleft();
    (, uint256 measured) = pool.processWithdrawals(address(portal), echoGas, batch);
    uint256 usedByCall = before - gasleft();

    assertLe(measured, usedByCall, "measured gas cannot exceed the gas the call actually burnt");
    assertGe(measured, usedByCall - TAIL_ALLOWANCE, "measured gas must cover the batch, not just part of it");
  }

  function test_GivenEmptyBatch_ThenQuoteNeverCalledAndNothingSettles()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-empty")
  {
    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](0);
    uint256 processorBefore = underlying.balanceOf(PROCESSOR);

    vm.prank(PROCESSOR);
    // `echoCount` would quote the context count, which is zero either way; `echoGas` would quote a non-zero
    // measurement, so a zero here proves the quote was skipped.
    (, uint256 totalSubsidy) = pool.processWithdrawals(address(portal), echoGas, batch);

    assertEq(totalSubsidy, 0);
    assertEq(underlying.balanceOf(PROCESSOR), processorBefore, "no tip settles for an empty batch");
  }

  function test_GivenBatch_ThenSettledBalancesMatchTheTipsAndReturnedSubsidy()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-settle")
  {
    // `echoCount` quotes a small, exactly predictable subsidy, and the manager is funded so the release lands.
    Pool.ProcessWithdrawalRequest[] memory batch = _threeWithdrawals();
    underlying.mint(address(portal), 300 ether);

    uint256 processorBefore = underlying.balanceOf(PROCESSOR);
    uint256 managerBefore = underlying.balanceOf(address(echoCount));

    vm.prank(PROCESSOR);
    (, uint256 totalSubsidy) = pool.processWithdrawals(address(portal), echoCount, batch);

    assertEq(totalSubsidy, 3, "subsidy is the echoed context count");
    // Three 2 ether tips, plus the subsidy the manager quoted.
    assertEq(underlying.balanceOf(PROCESSOR) - processorBefore, 6 ether + totalSubsidy, "processor nets both");
    assertEq(managerBefore - underlying.balanceOf(address(echoCount)), totalSubsidy, "subsidy left the manager");
  }

  function test_GivenFailingEntry_ThenItsGasIsExcludedFromTheMeasurement()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-skip")
  {
    // Same two valid withdrawals in both batches; the second batch also carries an entry signed by a key the
    // Portal does not know, so it reverts only after the Portal did nearly all of its work. That failed
    // attempt costs about 40k gas, and none of it may reach the manager.
    underlying.mint(address(portal), 600 ether);

    Pool.ProcessWithdrawalRequest[] memory clean = new Pool.ProcessWithdrawalRequest[](2);
    clean[0] = _buildWithdrawal(RECIPIENT_A, 100 ether, 2 ether, 0, bytes32(uint256(0xA1A)), 1);
    clean[1] = _buildWithdrawal(RECIPIENT_B, 100 ether, 2 ether, 0, bytes32(uint256(0xB1B)), 2);

    uint256 snapshot = vm.snapshotState();

    vm.prank(PROCESSOR);
    uint256 before = gasleft();
    (, uint256 cleanMeasured) = pool.processWithdrawals(address(portal), echoGas, clean);
    uint256 cleanUsedByCall = before - gasleft();

    vm.revertToState(snapshot);

    Pool.ProcessWithdrawalRequest[] memory withFailure = new Pool.ProcessWithdrawalRequest[](3);
    withFailure[0] = clean[0];
    withFailure[1] =
      _buildWithdrawal(RECIPIENT_C, 100 ether, 2 ether, 0, bytes32(uint256(0xC1C)), 3, _dummyPath(), 0xBAD);
    withFailure[2] = clean[1];

    vm.prank(PROCESSOR);
    before = gasleft();
    (Pool.ProcessResult[] memory results, uint256 measured) =
      pool.processWithdrawals(address(portal), echoGas, withFailure);
    uint256 usedByCall = before - gasleft();

    assertTrue(results[0].success);
    assertFalse(results[1].success, "the badly signed entry must fail");
    assertTrue(results[2].success);

    // The call itself burnt the failed attempt's gas...
    assertGt(usedByCall, cleanUsedByCall + 35_000, "the failing entry must cost real gas");
    // ...but the manager was quoted as if that entry had never been in the batch. The small residue is the
    // Pool's own loop bookkeeping for the extra entry, not the Portal attempt.
    assertApproxEqAbs(measured, cleanMeasured, 3000, "failed-attempt gas leaked into the measurement");
  }

  function test_GivenFailingEntry_ThenOnlySuccessfulContextsAreQuoted()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-skip-count")
  {
    underlying.mint(address(portal), 300 ether);

    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](3);
    batch[0] = _buildWithdrawal(RECIPIENT_A, 100 ether, 2 ether, 0, bytes32(uint256(0xA1A)), 1);
    batch[1] = _buildWithdrawal(RECIPIENT_C, 100 ether, 2 ether, 0, bytes32(uint256(0xA1A)), 3);
    batch[2] = _buildWithdrawal(RECIPIENT_B, 100 ether, 2 ether, 0, bytes32(uint256(0xB1B)), 2);

    uint256 processorBefore = underlying.balanceOf(PROCESSOR);

    vm.prank(PROCESSOR);
    (, uint256 totalSubsidy) = pool.processWithdrawals(address(portal), echoCount, batch);

    assertEq(totalSubsidy, 2, "only the two successful contexts are quoted");
    // Only the two successful entries pay their 2 ether tip.
    assertEq(underlying.balanceOf(PROCESSOR) - processorBefore, 4 ether + totalSubsidy);
  }

  function test_GivenEveryEntryFails_ThenQuoteNeverCalledAndNothingSettles()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-all-fail")
  {
    // The escrow cannot cover either withdrawal, so every Portal call reverts and no context reaches the manager.
    underlying.mint(address(portal), 1 ether);

    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](2);
    batch[0] = _buildWithdrawal(RECIPIENT_A, 100 ether, 1 ether, 0, bytes32(uint256(0xA1A)), 1);
    batch[1] = _buildWithdrawal(RECIPIENT_B, 100 ether, 1 ether, 0, bytes32(uint256(0xB1B)), 2);

    uint256 processorBefore = underlying.balanceOf(PROCESSOR);

    vm.prank(PROCESSOR);
    (Pool.ProcessResult[] memory results, uint256 totalSubsidy) =
      pool.processWithdrawals(address(portal), echoGas, batch);

    assertFalse(results[0].success);
    assertFalse(results[1].success);
    assertEq(totalSubsidy, 0, "a zero quote proves the manager was never called");
    assertEq(underlying.balanceOf(PROCESSOR), processorBefore, "no tip settles when every entry fails");
  }

  function test_GivenZeroQuotingManager_ThenBatchStillSettles()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-zero")
  {
    underlying.mint(address(portal), 100 ether);
    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](1);
    batch[0] = _buildWithdrawal(RECIPIENT_A, 100 ether, 2 ether, 0, bytes32(uint256(0xA1A)), 1);

    uint256 processorBefore = underlying.balanceOf(PROCESSOR);

    vm.prank(PROCESSOR);
    (, uint256 totalSubsidy) = pool.processWithdrawals(address(portal), echoZero, batch);

    assertEq(totalSubsidy, 0);
    assertEq(underlying.balanceOf(PROCESSOR) - processorBefore, 2 ether, "the tip settles even with no subsidy");
  }

  // ─── prover claims ───

  function test_GivenProverBatch_ThenMeasuredGasIsTheBatchExecutionMinusTheTail()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-measure-prover")
  {
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(4 ether, 0x1);
    underlying.mint(address(portal), 4 ether);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    uint256 before = gasleft();
    uint256 measured = pool.processProverClaims(portal, echoGas, batch);
    uint256 usedByCall = before - gasleft();

    assertLe(measured, usedByCall, "measured gas cannot exceed the gas the call actually burnt");
    assertGe(measured, usedByCall - TAIL_ALLOWANCE, "measured gas must cover the batch, not just part of it");
  }

  // ─── helpers ───

  function _threeWithdrawals() internal view returns (Pool.ProcessWithdrawalRequest[] memory batch) {
    batch = new Pool.ProcessWithdrawalRequest[](3);
    batch[0] = _buildWithdrawal(RECIPIENT_A, 100 ether, 2 ether, 0, bytes32(uint256(0xA1A)), 1);
    batch[1] = _buildWithdrawal(RECIPIENT_B, 100 ether, 2 ether, 0, bytes32(uint256(0xB1B)), 2);
    batch[2] = _buildWithdrawal(RECIPIENT_C, 100 ether, 2 ether, 0, bytes32(uint256(0xC1C)), 3);
  }
}
