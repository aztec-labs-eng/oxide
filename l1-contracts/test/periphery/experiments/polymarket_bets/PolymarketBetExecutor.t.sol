// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {TrieProof} from "@openzeppelin/contracts/utils/cryptography/TrieProof.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {PolymarketBetExecutor} from "@periphery/experiments/polymarket_bets/PolymarketBetExecutor.sol";
import {BetTerms, CheckpointedLogProof} from "@periphery/experiments/polymarket_bets/PolymarketBetTypes.sol";
import {PolymarketBetErrors} from "@periphery/experiments/polymarket_bets/PolymarketBetErrors.sol";
import {PolymarketBetTestBase} from "@test/periphery/experiments/polymarket_bets/PolymarketBetTestBase.sol";

contract PolymarketBetExecutorTest is PolymarketBetTestBase {
  bytes32 internal constant ALICE = keccak256("alice payout commitment");
  bytes32 internal constant BOB = keccak256("bob payout commitment");
  bytes32 internal constant CAROL = keccak256("carol payout commitment");
  bytes32 internal constant SYNTHETIC_CONDITION = keccak256("synthetic condition");

  BetTerms internal realBet;
  bytes32 internal realBetId;

  function setUp() public override {
    super.setUp();
    _loadFixtureCheckpoint(rootChain);
    realBet = _terms(_fixtureConditionId(), DEADLINE);
    realBetId = executor.betIdOf(realBet);
  }

  function test_WhenFriendsStake_ThenTheBetRecordsEachStakeUnderItsOutcome() external {
    vm.expectEmit(true, true, false, true, address(executor));
    emit PolymarketBetExecutor.BetOpened(realBetId, realBet.conditionId, 2, DEADLINE);
    _stake(realBet, 0, ALICE, 100 ether);
    _stake(realBet, 1, BOB, 50 ether);
    _stake(realBet, 0, CAROL, 30 ether);

    (bytes32 conditionId, uint64 deadline, uint8 outcomeCount,, PolymarketBetExecutor.Status status, uint256 total) =
      executor.$bets(realBetId);
    assertEq(conditionId, realBet.conditionId);
    assertEq(deadline, DEADLINE);
    assertEq(outcomeCount, 2);
    assertEq(uint8(status), uint8(PolymarketBetExecutor.Status.Open));
    assertEq(total, 180 ether);
    assertEq(executor.$outcomeTotals(realBetId, 0), 130 ether);
    assertEq(executor.$outcomeTotals(realBetId, 1), 50 ether);
    assertEq(executor.stakeCount(realBetId), 3);
    (bytes32 commitment, uint128 amount, uint8 outcome, bool claimed) = executor.$stakes(realBetId, 1);
    assertEq(commitment, BOB);
    assertEq(amount, 50 ether);
    assertEq(outcome, 1);
    assertFalse(claimed);
    assertEq(underlying.balanceOf(address(executor)), 180 ether);
  }

  function test_WhenAStakeCarriesATip_ThenTheRelayerIsPaidAndTheRestIsStaked() external {
    _stakeWithTip(realBet, 0, ALICE, 100 ether, 1 ether);
    assertEq(underlying.balanceOf(RELAYER), 1 ether);
    assertEq(executor.$outcomeTotals(realBetId, 0), 99 ether);
  }

  function test_WhenTheRealResolutionIsProven_ThenWinnersSplitThePotBackIntoAztec() external {
    _stake(realBet, 0, ALICE, 100 ether);
    _stake(realBet, 1, BOB, 50 ether);
    _stake(realBet, 0, CAROL, 30 ether);

    vm.warp(SETTLE_TIME);
    CheckpointedLogProof memory proof = _fixtureProof(RESOLUTION_LOG_INDEX);
    vm.expectEmit(true, false, false, true, address(executor));
    emit PolymarketBetExecutor.BetSettled(realBetId, PolymarketBetExecutor.Status.Won, 0, proof.blockNumber);
    uint256 before = gasleft();
    executor.settle(realBetId, proof);
    console2.log("settle with a real Polygon checkpoint and receipt proof, gas:", before - gasleft());

    uint256 pot = 180 ether;
    uint256 winners = 130 ether;
    uint256 alicePayout = 100 ether * pot / winners;
    uint256 carolPayout = 30 ether * pot / winners;
    uint256 portalBefore = underlying.balanceOf(address(portal));
    vm.recordLogs();
    executor.claim(realBetId, _one(0));
    executor.claim(realBetId, _one(2));
    Vm.Log[] memory logs = vm.getRecordedLogs();
    assertEq(_depositedTo(logs, ALICE), alicePayout);
    assertEq(_depositedTo(logs, CAROL), carolPayout);

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, alicePayout + carolPayout);
    assertLe(underlying.balanceOf(address(executor)), 1);
    vm.expectRevert(abi.encodeWithSelector(PolymarketBetErrors.PolymarketBetExecutor__NothingToClaim.selector, 1));
    executor.claim(realBetId, _one(1));
    vm.expectRevert(abi.encodeWithSelector(PolymarketBetErrors.PolymarketBetExecutor__AlreadyClaimed.selector, 0));
    executor.claim(realBetId, _one(0));
  }

  function _depositedTo(Vm.Log[] memory _logs, bytes32 _commitment) internal view returns (uint256 total) {
    for (uint256 i = 0; i < _logs.length; ++i) {
      if (
        _logs[i].emitter == address(portal) && _logs[i].topics[0] == Deposit.selector
          && _logs[i].topics[1] == _commitment
      ) {
        (uint256 amount,,) = abi.decode(_logs[i].data, (uint256, bytes32, uint256));
        total += amount;
      }
    }
  }

  function test_WhenTheProofIsReplayed_ThenTheSecondSettleReverts() external {
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    executor.settle(realBetId, _fixtureProof(RESOLUTION_LOG_INDEX));
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__BetNotOpen.selector);
    executor.settle(realBetId, _fixtureProof(RESOLUTION_LOG_INDEX));
  }

  function test_WhenTheLogIsAnotherConditionsResolution_ThenSettleReverts() external {
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__NotAConditionResolution.selector);
    executor.settle(realBetId, _fixtureProof(OTHER_CONDITION_LOG_INDEX));
  }

  function test_WhenTheLogIsFromAnotherContract_ThenSettleReverts() external {
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__NotAConditionResolution.selector);
    executor.settle(realBetId, _fixtureProof(ADAPTER_LOG_INDEX));
  }

  function test_WhenTheResolutionComesFromAnUnexpectedConditionalTokens_ThenSettleReverts() external {
    PolymarketBetExecutor other =
      new PolymarketBetExecutor(IOxidePortal(address(portal)), rootChain, address(0xDEAD), SETTLEMENT_WINDOW);
    executor = other;
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__NotAConditionResolution.selector);
    other.settle(realBetId, _fixtureProof(RESOLUTION_LOG_INDEX));
  }

  function test_WhenASiblingInTheBlockProofIsChanged_ThenSettleReverts() external {
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    CheckpointedLogProof memory proof = _fixtureProof(RESOLUTION_LOG_INDEX);
    proof.blockProof[3] = bytes32(uint256(proof.blockProof[3]) ^ 1);
    vm.expectRevert(PolymarketBetErrors.PolygonCheckpointProof__InvalidBlockProof.selector);
    executor.settle(realBetId, proof);
  }

  function test_WhenTheBlockTimestampIsChanged_ThenSettleReverts() external {
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    CheckpointedLogProof memory proof = _fixtureProof(RESOLUTION_LOG_INDEX);
    proof.blockTimestamp += 1;
    vm.expectRevert(PolymarketBetErrors.PolygonCheckpointProof__InvalidBlockProof.selector);
    executor.settle(realBetId, proof);
  }

  function test_WhenTheBlockProofIsShort_ThenSettleReverts() external {
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    CheckpointedLogProof memory proof = _fixtureProof(RESOLUTION_LOG_INDEX);
    bytes32[] memory short = new bytes32[](proof.blockProof.length - 1);
    for (uint256 i = 0; i < short.length; ++i) {
      short[i] = proof.blockProof[i];
    }
    proof.blockProof = short;
    vm.expectRevert(PolymarketBetErrors.PolygonCheckpointProof__InvalidBlockProof.selector);
    executor.settle(realBetId, proof);
  }

  function test_WhenTheBlockIsOutsideTheCheckpoint_ThenSettleReverts() external {
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    CheckpointedLogProof memory proof = _fixtureProof(RESOLUTION_LOG_INDEX);
    proof.blockNumber = vm.parseJsonUint(_fixture(), ".checkpointEnd") + 1;
    vm.expectRevert(PolymarketBetErrors.PolygonCheckpointProof__BlockNotInCheckpoint.selector);
    executor.settle(realBetId, proof);
  }

  function test_WhenTheCheckpointIsUnknown_ThenSettleReverts() external {
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    CheckpointedLogProof memory proof = _fixtureProof(RESOLUTION_LOG_INDEX);
    proof.headerNumber += 10_000;
    vm.expectRevert(PolymarketBetErrors.PolygonCheckpointProof__UnknownCheckpoint.selector);
    executor.settle(realBetId, proof);
  }

  function test_WhenTheReceiptProofProvesAnotherTransaction_ThenSettleReverts() external {
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    CheckpointedLogProof memory proof = _fixtureProof(RESOLUTION_LOG_INDEX);
    proof.transactionIndex += 1;
    vm.expectPartialRevert(TrieProof.TrieProofTraversalError.selector);
    executor.settle(realBetId, proof);
  }

  function test_WhenTheLogIndexIsOutOfRange_ThenSettleReverts() external {
    _stake(realBet, 0, ALICE, 10 ether);
    vm.warp(SETTLE_TIME);
    vm.expectRevert(PolymarketBetErrors.PolygonCheckpointProof__LogIndexOutOfRange.selector);
    executor.settle(realBetId, _fixtureProof(12));
  }

  function test_WhenTheBetClaimsAnotherOutcomeCount_ThenSettleRevertsAndStakesRefundAfterTheWindow() external {
    BetTerms memory threeWay = realBet;
    threeWay.outcomeCount = 3;
    bytes32 betId = executor.betIdOf(threeWay);
    _stake(threeWay, 2, ALICE, 10 ether);

    vm.warp(SETTLE_TIME);
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__OutcomeCountMismatch.selector);
    executor.settle(betId, _fixtureProof(RESOLUTION_LOG_INDEX));

    vm.warp(DEADLINE + SETTLEMENT_WINDOW + 1);
    vm.expectEmit(true, false, false, true, address(portal));
    emit Deposit(ALICE, 10 ether, bytes32(0), 0);
    executor.claim(betId, _one(0));
  }

  function test_WhenTheMarketResolvesFiftyFifty_ThenEveryoneIsRefunded() external {
    BetTerms memory terms = _terms(SYNTHETIC_CONDITION, DEADLINE);
    bytes32 betId = executor.betIdOf(terms);
    _stake(terms, 0, ALICE, 10 ether);
    _stake(terms, 1, BOB, 20 ether);

    uint256[] memory payouts = new uint256[](2);
    payouts[0] = 1;
    payouts[1] = 1;
    vm.warp(SETTLE_TIME);
    executor.settle(betId, _syntheticResolution(SYNTHETIC_CONDITION, payouts, RESOLUTION_TIME));

    assertTrue(executor.isRefunding(betId));
    vm.expectEmit(true, false, false, true, address(portal));
    emit Deposit(ALICE, 10 ether, bytes32(0), 0);
    vm.expectEmit(true, false, false, true, address(portal));
    emit Deposit(BOB, 20 ether, bytes32(0), 0);
    uint256[] memory indices = new uint256[](2);
    indices[1] = 1;
    executor.claim(betId, indices);
    assertEq(underlying.balanceOf(address(executor)), 0);
  }

  function test_WhenNobodyBackedTheWinner_ThenEveryoneIsRefunded() external {
    BetTerms memory terms = _terms(SYNTHETIC_CONDITION, DEADLINE);
    bytes32 betId = executor.betIdOf(terms);
    _stake(terms, 1, ALICE, 10 ether);
    _stake(terms, 1, BOB, 20 ether);

    uint256[] memory payouts = new uint256[](2);
    payouts[0] = 1;
    vm.warp(SETTLE_TIME);
    executor.settle(betId, _syntheticResolution(SYNTHETIC_CONDITION, payouts, RESOLUTION_TIME));

    assertTrue(executor.isRefunding(betId));
    executor.claim(betId, _one(1));
    (, uint128 amount,, bool claimed) = executor.$stakes(betId, 1);
    assertTrue(claimed);
    assertEq(underlying.balanceOf(address(executor)), 10 ether);
    assertEq(amount, 20 ether);
  }

  function test_WhenTheMarketResolvedBeforeTheDeadline_ThenTheBetIsVoid() external {
    BetTerms memory terms = _terms(SYNTHETIC_CONDITION, DEADLINE);
    bytes32 betId = executor.betIdOf(terms);
    _stake(terms, 0, ALICE, 10 ether);
    _stake(terms, 1, BOB, 20 ether);

    uint256[] memory payouts = new uint256[](2);
    payouts[0] = 1;
    executor.settle(betId, _syntheticResolution(SYNTHETIC_CONDITION, payouts, DEADLINE));

    assertTrue(executor.isRefunding(betId));
    vm.expectEmit(true, false, false, true, address(portal));
    emit Deposit(BOB, 20 ether, bytes32(0), 0);
    executor.claim(betId, _one(1));
  }

  function test_WhenAThreeWayMarketResolves_ThenOnlyTheWinningOutcomeIsPaid() external {
    BetTerms memory terms = _terms(SYNTHETIC_CONDITION, DEADLINE);
    terms.outcomeCount = 3;
    bytes32 betId = executor.betIdOf(terms);
    _stake(terms, 0, ALICE, 10 ether);
    _stake(terms, 1, BOB, 20 ether);
    _stake(terms, 2, CAROL, 30 ether);

    uint256[] memory payouts = new uint256[](3);
    payouts[2] = 1;
    vm.warp(SETTLE_TIME);
    executor.settle(betId, _syntheticResolution(SYNTHETIC_CONDITION, payouts, RESOLUTION_TIME));

    vm.expectEmit(true, false, false, true, address(portal));
    emit Deposit(CAROL, 60 ether, bytes32(0), 0);
    executor.claim(betId, _one(2));
    vm.expectRevert(abi.encodeWithSelector(PolymarketBetErrors.PolymarketBetExecutor__NothingToClaim.selector, 0));
    executor.claim(betId, _one(0));
  }

  function test_WhenNoProofLandsInTheWindow_ThenStakesRefundAndSettleIsClosed() external {
    _stake(realBet, 0, ALICE, 10 ether);
    _stake(realBet, 1, BOB, 5 ether);

    vm.warp(DEADLINE + SETTLEMENT_WINDOW);
    assertFalse(executor.isRefunding(realBetId));
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__NotClaimable.selector);
    executor.claim(realBetId, _one(0));

    vm.warp(DEADLINE + SETTLEMENT_WINDOW + 1);
    assertTrue(executor.isRefunding(realBetId));
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__SettlementWindowClosed.selector);
    executor.settle(realBetId, _fixtureProof(RESOLUTION_LOG_INDEX));

    vm.expectEmit(true, false, false, true, address(portal));
    emit Deposit(BOB, 5 ether, bytes32(0), 0);
    executor.claim(realBetId, _one(1));
  }

  function test_WhenAStakeArrivesAfterTheDeadline_ThenItBouncesBackIntoAztec() external {
    vm.warp(DEADLINE);
    vm.expectEmit(true, false, false, true, address(portal));
    emit Deposit(ALICE, 10 ether, bytes32(0), 0);
    vm.expectEmit(true, true, false, true, address(executor));
    emit PolymarketBetExecutor.StakeBounced(realBetId, ALICE, 10 ether);
    _stake(realBet, 0, ALICE, 10 ether);
    assertEq(executor.stakeCount(realBetId), 0);
    assertEq(underlying.balanceOf(address(executor)), 0);
  }

  function test_WhenAStakeArrivesAfterSettlement_ThenItBounces() external {
    BetTerms memory terms = _terms(SYNTHETIC_CONDITION, DEADLINE);
    bytes32 betId = executor.betIdOf(terms);
    _stake(terms, 0, ALICE, 10 ether);
    uint256[] memory payouts = new uint256[](2);
    payouts[0] = 1;
    executor.settle(betId, _syntheticResolution(SYNTHETIC_CONDITION, payouts, DEADLINE - 1));

    vm.expectEmit(true, true, false, true, address(executor));
    emit PolymarketBetExecutor.StakeBounced(betId, BOB, 7 ether);
    _stake(terms, 1, BOB, 7 ether);
    assertEq(executor.stakeCount(betId), 1);
  }

  function test_WhenTheOutcomeIsOutOfRange_ThenTheStakeBounces() external {
    vm.expectEmit(true, true, false, true, address(executor));
    emit PolymarketBetExecutor.StakeBounced(realBetId, ALICE, 10 ether);
    _stake(realBet, 2, ALICE, 10 ether);
    assertEq(executor.stakeCount(realBetId), 0);
  }

  function test_WhenTheOutcomeCountIsUnsupported_ThenTheStakeBounces() external {
    BetTerms memory terms = realBet;
    terms.outcomeCount = executor.MAX_OUTCOMES() + 1;
    vm.expectEmit(true, true, false, true, address(executor));
    emit PolymarketBetExecutor.StakeBounced(executor.betIdOf(terms), ALICE, 10 ether);
    _stake(terms, 0, ALICE, 10 ether);
  }

  function test_WhenTheTipTakesTheWholeAmount_ThenNothingIsStakedOrBounced() external {
    _stakeWithTip(realBet, 0, ALICE, 10 ether, 10 ether);
    assertEq(underlying.balanceOf(RELAYER), 10 ether);
    assertEq(executor.stakeCount(realBetId), 0);
  }

  function test_WhenThePayoutCommitmentIsZero_ThenTheWithdrawalReverts() external {
    IOxidePortal.WithdrawArgs memory args =
      _withdrawArgs(address(executor), 10 ether, _payload(realBet, 0, bytes32(0), 0), abi.encodePacked(RELAYER));
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__ZeroPayoutCommitment.selector);
    portal.withdraw(args);
  }

  function test_WhenThePayloadHasTheWrongLength_ThenTheWithdrawalReverts() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawArgs(
      address(executor), 10 ether, abi.encodePacked(_payload(realBet, 0, ALICE, 0), uint8(0)), abi.encodePacked(RELAYER)
    );
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__InvalidUserPayload.selector);
    portal.withdraw(args);
  }

  function test_WhenTheTipExceedsTheAmount_ThenTheWithdrawalReverts() external {
    IOxidePortal.WithdrawArgs memory args =
      _withdrawArgs(address(executor), 10 ether, _payload(realBet, 0, ALICE, 11 ether), abi.encodePacked(RELAYER));
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__RelayerTipExceedsAmount.selector);
    portal.withdraw(args);
  }

  function test_WhenTheCallerIsNotThePortal_ThenExecuteReverts() external {
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__UnauthorizedCaller.selector);
    executor.execute(IExecutor.Flow.Withdrawal, 1, _payload(realBet, 0, ALICE, 0), abi.encodePacked(RELAYER));
  }

  function test_WhenTheFlowIsARefund_ThenExecuteReverts() external {
    vm.prank(address(portal));
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__UnsupportedFlow.selector);
    executor.execute(IExecutor.Flow.FrozenNotesRefund, 1, _payload(realBet, 0, ALICE, 0), abi.encodePacked(RELAYER));
  }

  function test_WhenTheBetIsUnknown_ThenSettleAndClaimRevert() external {
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__BetNotOpen.selector);
    executor.settle(keccak256("unknown"), _fixtureProof(RESOLUTION_LOG_INDEX));
    vm.expectRevert(PolymarketBetErrors.PolymarketBetExecutor__NotClaimable.selector);
    executor.claim(keccak256("unknown"), _one(0));
  }
}
