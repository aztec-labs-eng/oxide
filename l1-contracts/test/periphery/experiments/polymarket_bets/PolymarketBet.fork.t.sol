// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {IPolygonRootChain} from "@periphery/experiments/polymarket_bets/interfaces/IPolygonRootChain.sol";
import {PolymarketBetExecutor} from "@periphery/experiments/polymarket_bets/PolymarketBetExecutor.sol";
import {BetTerms, CheckpointedLogProof} from "@periphery/experiments/polymarket_bets/PolymarketBetTypes.sol";
import {PolymarketBetTestBase} from "@test/periphery/experiments/polymarket_bets/PolymarketBetTestBase.sol";

contract PolymarketBetForkTest is PolymarketBetTestBase {
  IPolygonRootChain internal constant POLYGON_ROOT_CHAIN =
    IPolygonRootChain(0x86E4Dc95c7FBdBf52e33D563BbDB00823894C287);
  uint256 internal constant FORK_BLOCK = 26_449_600;

  bytes32 internal constant WINNER = keccak256("fork winner payout commitment");
  bytes32 internal constant LOSER = keccak256("fork loser payout commitment");

  bool internal live;

  function setUp() public override {
    string memory rpc = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
    if (bytes(rpc).length == 0) {
      console2.log("MAINNET_FORK_RPC_URL is not set, so the Polymarket bet fork test is skipped.");
      return;
    }
    live = true;
    vm.createSelectFork(rpc, FORK_BLOCK);
    super.setUp();
    executor = _newExecutor(POLYGON_ROOT_CHAIN);
  }

  function test_GivenMainnet_ThenTheRootChainHoldsTheFixtureCheckpoint() external {
    _requireFork();
    string memory json = _fixture();
    (bytes32 root, uint256 start, uint256 end,,) =
      POLYGON_ROOT_CHAIN.headerBlocks(vm.parseJsonUint(json, ".headerNumber"));
    assertEq(root, vm.parseJsonBytes32(json, ".checkpointRoot"), "the checkpoint root differs");
    assertEq(start, vm.parseJsonUint(json, ".checkpointStart"), "the checkpoint start differs");
    assertEq(end, vm.parseJsonUint(json, ".checkpointEnd"), "the checkpoint end differs");
  }

  function test_GivenTheRealRootChain_WhenTheResolutionIsProven_ThenTheWinnerTakesThePot() external {
    _requireFork();
    BetTerms memory terms = _terms(_fixtureConditionId(), DEADLINE);
    bytes32 betId = executor.betIdOf(terms);
    _stake(terms, 0, WINNER, 40 ether);
    _stake(terms, 1, LOSER, 60 ether);

    vm.warp(SETTLE_TIME);
    CheckpointedLogProof memory proof = _fixtureProof(RESOLUTION_LOG_INDEX);
    uint256 before = gasleft();
    executor.settle(betId, proof);
    console2.log("fork: settle against the mainnet RootChain, gas:", before - gasleft());

    (,,, uint8 winningOutcome, PolymarketBetExecutor.Status status,) = executor.$bets(betId);
    assertEq(uint8(status), uint8(PolymarketBetExecutor.Status.Won));
    assertEq(winningOutcome, 0);

    vm.recordLogs();
    executor.claim(betId, _one(0));
    Vm.Log[] memory logs = vm.getRecordedLogs();
    bool paid;
    for (uint256 i = 0; i < logs.length; ++i) {
      if (logs[i].emitter == address(portal) && logs[i].topics[0] == Deposit.selector && logs[i].topics[1] == WINNER) {
        (uint256 amount,,) = abi.decode(logs[i].data, (uint256, bytes32, uint256));
        assertEq(amount, 100 ether);
        paid = true;
      }
    }
    assertTrue(paid, "the winner was not paid back into Aztec");
  }

  function _requireFork() internal {
    if (!live) {
      vm.skip(true, "MAINNET_FORK_RPC_URL is not set");
    }
  }
}
