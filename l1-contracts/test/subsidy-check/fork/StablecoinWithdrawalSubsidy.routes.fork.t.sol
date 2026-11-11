// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";

import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {LITE_PSM_USDC_POCKET} from "@periphery/StablecoinWithdrawalExecutor.sol";
import {USDT, THREE_POOL} from "@periphery/ThreePoolLib.sol";

import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";
import {
  StablecoinWithdrawalSubsidyRouteFixture
} from "@test/subsidy-check/fork/StablecoinWithdrawalSubsidyRouteFixture.sol";

contract RefundingRecipient {
  uint256 internal $slot;

  receive() external payable {
    $slot = 1;
    this.clear();
  }

  function clear() external {
    $slot = 0;
  }
}

/// forge-config: default.isolate = true
contract StablecoinWithdrawalSubsidyRoutesForkTest is StablecoinWithdrawalSubsidyRouteFixture {
  uint256 internal constant ZERO_TIP_TAIL_GAS = 22_000;

  function test_GivenTheUsdcRouteWithPsmDust_ThenTheSubsidyPaysItsGas() external givenTeeIsRegistered("tee") {
    route.extraAmount = PSM_DUST;
    (uint256 txGas, uint256 priced) = _relayRoute("USDC, PSM dust", ROUTE_USDC, 0, RELAYED_WITHDRAWAL_PATH_DEPTH);
    _assertPaysItsGas("USDC, PSM dust", txGas, priced);
  }

  function test_GivenAZeroTip_ThenTheSubsidyUnderpaysOnlyTheSlotThatTheTipWrites()
    external
    givenTeeIsRegistered("tee")
  {
    route.route = ROUTE_DAI;
    (uint256 txGas, uint256 priced) = _relayCurrentRoute("DAI, zero tip", RELAYED_WITHDRAWAL_PATH_DEPTH);
    console2.log("DAI, zero tip tx gas", txGas);
    console2.log("DAI, zero tip priced", priced);
    assertLe(priced, txGas, "the subsidy pays more gas than the relayer's transaction uses: a relayer farms it");
    assertGe(
      priced + ZERO_TIP_TAIL_GAS + PRICED_EXIT_TOLERANCE,
      txGas,
      "the subsidy underpays a zero tip by more than the payout slot that the tip writes"
    );
  }
}

/// forge-config: default.isolate = true
contract StablecoinWithdrawalSubsidyRouteRecipientForkTest is StablecoinWithdrawalSubsidyRouteFixture {
  uint256 internal constant DONATION = 1;

  RefundingRecipient internal refundingRecipient;

  function setUp() public override {
    super.setUp();
    refundingRecipient = new RefundingRecipient();
  }

  function test_GivenAGasShareToARecipientThatMakesARefund_ThenTheSubsidyPricesAtMostTheGasOfTheTransaction()
    external
    givenTeeIsRegistered("tee")
  {
    route.route = ROUTE_DAI;
    route.daiForGas = GAS_SHARE;
    route.relayerTip = RELAYED_WITHDRAWAL_TIP;
    (uint256 txGas, uint256 priced) = _relayCurrentRouteTo(
      "DAI, gas share, refunding recipient", address(refundingRecipient), RELAYED_WITHDRAWAL_PATH_DEPTH
    );
    assertGt(address(refundingRecipient).balance, 0, "the recipient did not get the gas share");
    _assertPricesAtMostTheGas("DAI, gas share, refunding recipient", txGas, priced);
  }

  function test_GivenAGasShareToADelegatedEoa_ThenTheSubsidyPricesAtMostTheGasOfTheTransaction()
    external
    givenTeeIsRegistered("tee")
  {
    address delegated = makeAddr("delegatedRecipient");
    vm.etch(delegated, abi.encodePacked(hex"ef0100", address(refundingRecipient)));
    route.route = ROUTE_DAI;
    route.daiForGas = GAS_SHARE;
    route.relayerTip = RELAYED_WITHDRAWAL_TIP;
    (uint256 txGas, uint256 priced) =
      _relayCurrentRouteTo("DAI, gas share, delegated EOA", delegated, RELAYED_WITHDRAWAL_PATH_DEPTH);
    assertGt(delegated.balance, 0, "the recipient did not get the gas share");
    _assertPricesAtMostTheGas("DAI, gas share, delegated EOA", txGas, priced);
  }

  function test_GivenARecipientWithCodeAndNoGasShare_ThenTheSubsidyPaysItsGas() external givenTeeIsRegistered("tee") {
    route.route = ROUTE_DAI;
    route.relayerTip = RELAYED_WITHDRAWAL_TIP;
    (uint256 txGas, uint256 priced) =
      _relayCurrentRouteTo("DAI, recipient with code", address(refundingRecipient), RELAYED_WITHDRAWAL_PATH_DEPTH);
    _assertPaysItsGas("DAI, recipient with code", txGas, priced);
  }

  function test_GivenTheRelayerAsTheRecipientOfUsdc_ThenTheSubsidyPaysItsGas() external givenTeeIsRegistered("tee") {
    route.route = ROUTE_USDC;
    route.relayerTip = RELAYED_WITHDRAWAL_TIP;
    (uint256 txGas, uint256 priced) =
      _relayCurrentRouteTo("USDC, relayer is the recipient", WITHDRAWAL_RELAYER, RELAYED_WITHDRAWAL_PATH_DEPTH);
    _assertPaysItsGas("USDC, relayer is the recipient", txGas, priced);
  }

  function test_GivenThePsmOfTheUsdcRoute_ThenItsPocketIsThePocketThatTheSubsidyRefuses() external view {
    assertEq(psmPocket, LITE_PSM_USDC_POCKET, "the PSM pays USDC from another pocket than the subsidy refuses");
  }

  function test_GivenThePotAsTheRecipient_ThenTheSubsidyPricesAtMostTheGasOfTheTransaction()
    external
    givenTeeIsRegistered("tee")
  {
    route.route = ROUTE_DAI;
    route.relayerTip = RELAYED_WITHDRAWAL_TIP;
    (uint256 txGas, uint256 priced) = _relayToThePot();
    _assertPricesAtMostTheGas("DAI, the pot is the recipient", txGas, priced);
  }

  function test_GivenThePsmPocketAsTheRecipientOfUsdc_ThenTheSubsidyPricesAtMostTheGasOfTheTransaction()
    external
    givenTeeIsRegistered("tee")
  {
    route.route = ROUTE_USDC;
    route.relayerTip = RELAYED_WITHDRAWAL_TIP;
    (uint256 txGas, uint256 priced) =
      _relayCurrentRouteTo("USDC, the PSM pocket is the recipient", psmPocket, RELAYED_WITHDRAWAL_PATH_DEPTH);
    _assertPricesAtMostTheGas("USDC, the PSM pocket is the recipient", txGas, priced);
  }

  function test_GivenThe3poolAsTheRecipientOfUsdtAndDonations_ThenTheSubsidyPricesAtMostTheGasOfTheTransaction()
    external
    givenTeeIsRegistered("tee")
  {
    _dealDai(address(operationExecutor), DONATION);
    _dealDai(address(stablecoinWithdrawalExecutor), DONATION);
    deal(address(USDT), address(stablecoinWithdrawalExecutor), DONATION);
    route.route = ROUTE_USDT;
    route.relayerTip = RELAYED_WITHDRAWAL_TIP;
    (uint256 txGas, uint256 priced) =
      _relayCurrentRouteTo("USDT, the 3pool is the recipient", address(THREE_POOL), RELAYED_WITHDRAWAL_PATH_DEPTH);
    _assertPricesAtMostTheGas("USDT, the 3pool is the recipient", txGas, priced);
  }

  function _relayToThePot() internal returns (uint256 txGas, uint256 priced) {
    address pot = address(stablecoinWithdrawalSubsidy);
    bytes memory outer = abi.encodeCall(
      OperationExecutor.execute,
      (pot, _relayedWithdrawalCall(pot, RELAYED_WITHDRAWAL_PATH_DEPTH), _payoutToken(), 0, 0, 0)
    );
    _coolEveryAccountOfTheRelay(pot);
    vm.prank(WITHDRAWAL_RELAYER, WITHDRAWAL_RELAYER);
    (bool ok, bytes memory ret) = address(operationExecutor).call(outer);
    require(ok, "the relayed exit reverted");
    txGas = RelayerTransaction.lastIsolatedTxGas();
    console2.log("DAI, the pot is the recipient refund", uint256(int256(vm.lastCallGas().gasRefunded)));
    assertTrue(portal.$isWithdrawalSpent(RELAYED_WITHDRAWAL_ID), "the withdrawal lands");
    uint256 subsidy = abi.decode(ret, (uint256)) - RELAYED_WITHDRAWAL_TIP;
    priced = (subsidy * 1e18) / (RELAY_GAS_PRICE * _feedTokenWeiPerEth());
  }

  function _assertPricesAtMostTheGas(string memory _label, uint256 _txGas, uint256 _priced) internal pure {
    console2.log(_label, "tx gas", _txGas);
    console2.log(_label, "priced", _priced);
    assertLe(_priced, _txGas, "the subsidy pays more gas than the relayer's transaction uses: a relayer farms it");
  }
}
