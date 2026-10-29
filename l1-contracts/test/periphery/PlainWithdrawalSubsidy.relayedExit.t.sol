// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";

import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

import {RelayedExit, PricedExitAssertions} from "@test/periphery/RelayedExit.sol";

contract PlainWithdrawalSubsidyRelayedExitTest is RelayedExit, PricedExitAssertions {
  uint256 internal constant CEILING_HEADROOM_PERCENT = 110;
  uint256 internal constant BUSY_CHECKPOINT_PATH_DEPTH = 12;
  uint256 internal constant DEEPEST_WITHDRAWAL_PATH_DEPTH = 20;

  function test_GivenAWithdrawalAtTheShallowestPath_ThenTheSubsidyPaysItsGas() external givenTeeIsRegistered("tee") {
    (uint256 txGas, uint256 priced) = _relayWithdrawalAtDepth(RELAYED_WITHDRAWAL_PATH_DEPTH);
    _assertPaysItsGas("withdrawal, shallowest path", txGas, priced);
  }

  function test_GivenAWithdrawalFromABusyCheckpoint_ThenTheSubsidyPaysItsGas() external givenTeeIsRegistered("tee") {
    (uint256 txGas, uint256 priced) = _relayWithdrawalAtDepth(BUSY_CHECKPOINT_PATH_DEPTH);
    _assertPaysItsGas("withdrawal, busy checkpoint", txGas, priced);
  }

  function test_GivenAOneNoteFrozenNotesRefund_ThenTheSubsidyPaysItsGas() external givenTeeIsRegistered("tee") {
    (uint256 txGas, uint256 priced) = _relayFrozenNotesRefund(1);
    _assertPaysItsGas("frozen notes refund, one note", txGas, priced);
  }

  function test_GivenAFrozenNotesRefundOfTheMostNotes_ThenTheSubsidyPaysItsGas() external givenTeeIsRegistered("tee") {
    (uint256 txGas, uint256 priced) = _relayFrozenNotesRefund(OxideConstants.MAX_FROZEN_NOTES_PER_REFUND);
    _assertPaysItsGas("frozen notes refund, most notes", txGas, priced);
  }

  function test_GivenAOneDepositFrozenDepositsRefund_ThenTheSubsidyPaysItsGas() external givenTeeIsRegistered("tee") {
    (uint256 txGas, uint256 priced) = _relayFrozenDepositsRefund(1);
    _assertPaysItsGas("frozen deposits refund, one deposit", txGas, priced);
  }

  function test_GivenAFrozenDepositsRefundOfTheMostDeposits_ThenTheSubsidyPaysItsGas()
    external
    givenTeeIsRegistered("tee")
  {
    (uint256 txGas, uint256 priced) = _relayFrozenDepositsRefund(OxideConstants.MAX_FROZEN_DEPOSITS_PER_REFUND);
    _assertPaysItsGas("frozen deposits refund, most deposits", txGas, priced);
  }

  function test_GivenAnUnprocessedDepositRefund_ThenTheSubsidyPaysItsGas() external givenTeeIsRegistered("tee") {
    (uint256 txGas, uint256 priced) = _relayUnprocessedDepositRefund();
    _assertPaysItsGas("unprocessed deposit refund", txGas, priced);
  }

  function test_GivenTheDeepestWithdrawal_ThenTheCeilingCoversItsChainCost() external givenTeeIsRegistered("tee") {
    (uint256 txGas,) = _relayWithdrawalAtDepth(DEEPEST_WITHDRAWAL_PATH_DEPTH);
    _assertCeilingCovers(IExecutor.Flow.Withdrawal, txGas + HARNESS_TO_CHAIN_WITHDRAWAL_RELAY);
  }

  function test_GivenAFrozenNotesRefundOfTheMostNotes_ThenTheCeilingCoversItsChainCost()
    external
    givenTeeIsRegistered("tee")
  {
    (uint256 txGas,) = _relayFrozenNotesRefund(OxideConstants.MAX_FROZEN_NOTES_PER_REFUND);
    _assertCeilingCovers(
      IExecutor.Flow.FrozenNotesRefund, txGas + _frozenNotesVerificationGas() + HARNESS_TO_CHAIN_WITHDRAWAL_RELAY
    );
  }

  function test_GivenAFrozenDepositsRefundOfTheMostDeposits_ThenTheCeilingCoversItsChainCost()
    external
    givenTeeIsRegistered("tee")
  {
    (uint256 txGas,) = _relayFrozenDepositsRefund(OxideConstants.MAX_FROZEN_DEPOSITS_PER_REFUND);
    _assertCeilingCovers(
      IExecutor.Flow.FrozenDepositsRefund, txGas + _frozenDepositVerificationGas() + HARNESS_TO_CHAIN_WITHDRAWAL_RELAY
    );
  }

  function test_GivenAnUnprocessedDepositRefund_ThenTheCeilingCoversItsChainCost()
    external
    givenTeeIsRegistered("tee")
  {
    (uint256 txGas,) = _relayUnprocessedDepositRefund();
    _assertCeilingCovers(
      IExecutor.Flow.UnprocessedDepositRefund,
      txGas + _unprocessedDepositVerificationGas() + HARNESS_TO_CHAIN_WITHDRAWAL_RELAY
    );
  }

  function _assertCeilingCovers(IExecutor.Flow _flow, uint256 _chainCost) internal view {
    uint256 ceiling = plainWithdrawalSubsidy.exitGasCeiling(_flow);
    console2.log("chain cost", _chainCost, "ceiling", ceiling);
    assertGe(ceiling, _chainCost, "the ceiling clips an honest exit");
    assertLe(
      ceiling,
      (_chainCost * CEILING_HEADROOM_PERCENT) / 100,
      "the ceiling is more than 10% above an honest exit: calibrate it again, see src/periphery/README.md"
    );
  }
}

contract PlainWithdrawalSubsidyRelayerWithNoTokenTest is RelayedExit, PricedExitAssertions {
  function test_GivenARelayerWithNoToken_ThenTheSubsidyPaysItsGas() external givenTeeIsRegistered("tee") {
    (uint256 txGas, uint256 priced) = _relayWithdrawalAtDepth(RELAYED_WITHDRAWAL_PATH_DEPTH);
    _assertPaysItsGas("withdrawal, relayer with no token", txGas, priced);
  }

  function _relayerHoldsToken() internal pure override returns (bool) {
    return false;
  }
}

contract PlainWithdrawalSubsidyOperationExecutorHoldsTokenTest is RelayedExit, PricedExitAssertions {
  function setUp() public override {
    super.setUp();
    _fund(address(operationExecutor), 1);
  }

  function test_GivenAnOperationExecutorThatHoldsTheToken_ThenTheSubsidyPaysItsGas()
    external
    givenTeeIsRegistered("tee")
  {
    (uint256 txGas, uint256 priced) = _relayWithdrawalAtDepth(RELAYED_WITHDRAWAL_PATH_DEPTH);
    _assertPaysItsGas("withdrawal, operation executor holds the token", txGas, priced);
  }
}

contract PlainWithdrawalSubsidyWithdrawalExecutorHoldsTokenTest is RelayedExit, PricedExitAssertions {
  function setUp() public override {
    super.setUp();
    _fund(address(plainWithdrawalExecutor), 1);
  }

  function test_GivenAWithdrawalExecutorThatHoldsTheToken_ThenTheSubsidyPaysItsGas()
    external
    givenTeeIsRegistered("tee")
  {
    (uint256 txGas, uint256 priced) = _relayWithdrawalAtDepth(RELAYED_WITHDRAWAL_PATH_DEPTH);
    _assertPaysItsGas("withdrawal, withdrawal executor holds the token", txGas, priced);
  }
}
