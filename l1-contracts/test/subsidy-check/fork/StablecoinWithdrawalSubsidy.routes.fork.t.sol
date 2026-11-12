// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";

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
contract StablecoinWithdrawalSubsidyRouteRecipientGapForkTest is StablecoinWithdrawalSubsidyRouteFixture {
  uint256 internal constant RESTORED_ZERO_SLOT_REFUND = 19_900;
  uint256 internal constant RELAYER_SLOT_TAIL_SAVING = 4800;

  RefundingRecipient internal refundingRecipient;

  function setUp() public override {
    super.setUp();
    refundingRecipient = new RefundingRecipient();
  }

  function test_Gap_OX2413_GivenAGasShareToARecipientThatMakesARefund_ThenTheSubsidyPricesThatRefund()
    external
    givenTeeIsRegistered("tee")
  {
    route.route = ROUTE_DAI;
    route.daiForGas = GAS_SHARE;
    route.relayerTip = RELAYED_WITHDRAWAL_TIP;
    (uint256 txGas, uint256 priced) = _relayCurrentRouteTo(
      "DAI, gas share, refunding recipient", address(refundingRecipient), RELAYED_WITHDRAWAL_PATH_DEPTH
    );
    console2.log("DAI, gas share, refunding recipient tx gas", txGas);
    console2.log("DAI, gas share, refunding recipient priced", priced);
    assertGt(priced, txGas, "the subsidy prices the refund of the recipient: the gap is fixed, remove this test");
    assertLe(
      priced - txGas, RESTORED_ZERO_SLOT_REFUND, "the subsidy prices more than the refund that the recipient made"
    );
  }

  function test_Gap_OX2413_GivenTheRelayerAsTheRecipient_ThenTheSubsidyPricesTheTailThatTheWithdrawalWarms()
    external
    givenTeeIsRegistered("tee")
  {
    route.route = ROUTE_DAI;
    route.relayerTip = RELAYED_WITHDRAWAL_TIP;
    (uint256 txGas, uint256 priced) =
      _relayCurrentRouteTo("DAI, relayer is the recipient", WITHDRAWAL_RELAYER, RELAYED_WITHDRAWAL_PATH_DEPTH);
    console2.log("DAI, relayer is the recipient tx gas", txGas);
    console2.log("DAI, relayer is the recipient priced", priced);
    assertGt(priced, txGas, "the subsidy prices the warm relayer slot: the gap is fixed, remove this test");
    assertLe(
      priced - txGas, RELAYER_SLOT_TAIL_SAVING, "the subsidy prices more than the tail that the withdrawal warms"
    );
  }
}
