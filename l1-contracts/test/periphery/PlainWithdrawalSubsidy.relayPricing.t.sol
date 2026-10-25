// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {EthUsdMinOutLib} from "@periphery/EthUsdMinOutLib.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {RelayedExit} from "@test/periphery/RelayedExit.sol";

contract PlainWithdrawalSubsidyRelayPricingTest is RelayedExit {
  uint256 internal constant BASE_FEE = RELAY_GAS_PRICE;
  uint256 internal constant TOKEN_WEI_PER_GAS_WEI = 2500;
  uint256 internal constant UNCAPPED = 1000 ether;

  address internal immutable RECIPIENT = makeAddr("relayPricingRecipient");

  function setUp() public override {
    super.setUp();
    vm.warp(1 days);
  }

  function test_GivenAGasPriceAtTheStartPrice_ThenTheExitLandsWithoutASubsidy() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    _price(IExecutor.Flow.Withdrawal, BASE_FEE, UNCAPPED);

    assertEq(_relayedSubsidy(exit), 0);
  }

  function test_GivenAGasPriceBelowTheStartPrice_ThenTheExitLandsWithoutASubsidy()
    external
    givenTeeIsRegistered("tee")
  {
    bytes memory exit = _withdrawal();
    _price(IExecutor.Flow.Withdrawal, BASE_FEE + 1, UNCAPPED);

    assertEq(_relayedSubsidy(exit), 0);
  }

  function test_GivenAGasPriceAboveTheStartPrice_ThenTheSubsidyPaysOnlyTheExcess()
    external
    givenTeeIsRegistered("tee")
  {
    bytes memory exit = _withdrawal();
    uint256 gas = _meteredGas(exit);
    _price(IExecutor.Flow.Withdrawal, 1 gwei, UNCAPPED);

    assertEq(_relayedSubsidy(exit), _tokens(gas, BASE_FEE - 1 gwei));
  }

  function test_GivenATipUnderThePriorityCap_ThenTheSubsidyPaysTheTxGasPrice() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    uint256 gas = _meteredGas(exit);
    uint256 tip = OxideConstants.MAX_PRIORITY_FEE_WEI / 2;
    vm.txGasPrice(BASE_FEE + tip);

    assertEq(_relayedSubsidy(exit), _tokens(gas, BASE_FEE + tip));
  }

  function test_GivenATipAboveThePriorityCap_ThenTheSubsidyPaysTheBaseFeePlusTheCap()
    external
    givenTeeIsRegistered("tee")
  {
    bytes memory exit = _withdrawal();
    uint256 gas = _meteredGas(exit);
    vm.txGasPrice(BASE_FEE + OxideConstants.MAX_PRIORITY_FEE_WEI + 5 gwei);

    assertEq(_relayedSubsidy(exit), _tokens(gas, BASE_FEE + OxideConstants.MAX_PRIORITY_FEE_WEI));
  }

  function test_GivenAGasCostAboveTheCap_ThenTheSubsidyPaysTheCap() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    uint256 cap = _tokens(_meteredGas(exit), BASE_FEE) / 2;
    _price(IExecutor.Flow.Withdrawal, 0, cap);

    assertEq(_relayedSubsidy(exit), cap);
  }

  function test_GivenAPotBelowTheGasCost_ThenTheSubsidyPaysThePot() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    uint256 pot = _tokens(_meteredGas(exit), BASE_FEE) / 2;
    _setPot(pot);

    assertEq(_relayedSubsidy(exit), pot);
    assertEq(underlying.balanceOf(address(plainWithdrawalSubsidy)), 0, "the subsidy pays out its whole pot");
  }

  function test_GivenAnEmptyPot_ThenTheExitLandsWithoutASubsidy() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    _setPot(0);

    assertEq(_relayedSubsidy(exit), 0);
  }

  function test_GivenOnlyTheRefundFlowsPriced_ThenAWithdrawalLandsWithoutASubsidyAndARefundIsSubsidized()
    external
    givenTeeIsRegistered("tee")
  {
    bytes memory exit = _withdrawal();
    _price(IExecutor.Flow.Withdrawal, 0, 0);

    assertEq(_relayedSubsidy(exit), 0, "the withdrawal flow is unpriced");
    (, uint256 refundPriced) = _relayFrozenNotesRefund(1);
    assertGt(refundPriced, 0, "the refund flow keeps its own pricing");
  }

  function test_GivenAStaleFeed_ThenTheExitLandsWithoutASubsidy() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    _feed().setUpdatedAt(block.timestamp - EthUsdMinOutLib.MAX_PRICE_AGE - 1);

    assertEq(_relayedSubsidy(exit), 0);
  }

  function test_GivenAFeedDatedAhead_ThenTheExitLandsWithoutASubsidy() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    _feed().setUpdatedAt(block.timestamp + 1);

    assertEq(_relayedSubsidy(exit), 0);
  }

  function test_GivenAZeroFeedPrice_ThenTheExitLandsWithoutASubsidy() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    _feed().setAnswer(0);

    assertEq(_relayedSubsidy(exit), 0);
  }

  function test_GivenANegativeFeedPrice_ThenTheExitLandsWithoutASubsidy() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    _feed().setAnswer(-1);

    assertEq(_relayedSubsidy(exit), 0);
  }

  function test_GivenAFeedAtItsMaxAge_ThenTheSubsidyPaysAtTheFeedPrice() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    _feedAnswers(2500e8, block.timestamp);
    uint256 gas = _meteredGas(exit);
    _feedAnswers(2500e8, block.timestamp - EthUsdMinOutLib.MAX_PRICE_AGE);

    assertEq(_relayedSubsidy(exit), _tokens(gas, BASE_FEE));
  }

  function test_GivenTheEthPriceDoubles_ThenTheSubsidyDoubles() external givenTeeIsRegistered("tee") {
    bytes memory exit = _withdrawal();
    _feedAnswers(2500e8, block.timestamp);
    uint256 gas = _meteredGas(exit);
    _feedAnswers(5000e8, block.timestamp);

    assertEq(_relayedSubsidy(exit), 2 * _tokens(gas, BASE_FEE));
  }

  function _withdrawal() internal returns (bytes memory) {
    return _relayedWithdrawalCall(RECIPIENT, RELAYED_WITHDRAWAL_PATH_DEPTH);
  }

  function _meteredGas(bytes memory _exit) internal returns (uint256 gas) {
    uint256 snapshot = vm.snapshotState();
    uint256 subsidy = _relayedSubsidy(_exit);
    vm.revertToState(snapshot);
    gas = subsidy / _tokens(1, BASE_FEE);
    assertEq(_tokens(gas, BASE_FEE), subsidy, "the reference relay is priced per whole gas");
  }

  function _relayedSubsidy(bytes memory _exit) internal returns (uint256 subsidy) {
    (, subsidy) = _sendRelay(_exit, RECIPIENT);
    assertTrue(portal.$isWithdrawalSpent(RELAYED_WITHDRAWAL_ID), "the exit lands");
  }

  function _tokens(uint256 _gas, uint256 _gasPrice) internal pure returns (uint256) {
    return _gas * _gasPrice * TOKEN_WEI_PER_GAS_WEI;
  }

  function _price(IExecutor.Flow _flow, uint256 _startPriceWei, uint256 _maxSubsidy) internal {
    vm.prank(OWNER);
    plainWithdrawalSubsidy.setFlowPricing(
      _flow, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: _startPriceWei, maxSubsidy: _maxSubsidy})
    );
  }

  function _setPot(uint256 _amount) internal {
    vm.prank(OWNER);
    plainWithdrawalSubsidy.defund(underlying);
    underlying.mint(address(plainWithdrawalSubsidy), _amount);
  }

  function _feedAnswers(int256 _answer, uint256 _updatedAt) internal {
    _feed().setAnswer(_answer);
    _feed().setUpdatedAt(_updatedAt);
  }

  function _feed() internal view returns (MockV3Aggregator) {
    return MockV3Aggregator(address(ethUsdFeed));
  }
}
