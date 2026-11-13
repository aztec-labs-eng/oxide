// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {StablecoinWithdrawalSubsidy} from "@periphery/StablecoinWithdrawalSubsidy.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {RelayedExit} from "@test/periphery/RelayedExit.sol";
import {RelayedExit, PricedExitAssertions} from "@test/periphery/RelayedExit.sol";

contract StablecoinWithdrawalSubsidyRelayPricingTest is RelayedExit {
  uint256 internal constant BASE_FEE = RELAY_GAS_PRICE;
  uint256 internal constant UNCAPPED = 1000 ether;

  address internal immutable RECIPIENT = makeAddr("relayPricingRecipient");

  function setUp() public override {
    super.setUp();
    vm.warp(1 days);
  }

  function test_GivenAGasPriceAtTheStartPriceAndAFeedThatReverts_ThenTheExitLandsWithoutReadingTheFeed()
    external
    givenTeeIsRegistered("tee")
  {
    bytes memory exit = _relayedWithdrawalCall(RECIPIENT, RELAYED_WITHDRAWAL_PATH_DEPTH);
    vm.prank(OWNER);
    stablecoinWithdrawalSubsidy.setPricing(
      StablecoinWithdrawalSubsidy.Pricing({startPriceWei: BASE_FEE, maxSubsidy: UNCAPPED})
    );
    vm.mockCallRevert(address(ethUsdFeed), abi.encodeWithSelector(AggregatorV3Interface.latestRoundData.selector), "");

    (, uint256 subsidy) = _sendRelay(exit, RECIPIENT);

    assertTrue(portal.$isWithdrawalSpent(RELAYED_WITHDRAWAL_ID), "the exit lands");
    assertEq(subsidy, 0);
  }
}

contract StablecoinWithdrawalSubsidyOperationExecutorHoldsTokenTest is RelayedExit, PricedExitAssertions {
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
