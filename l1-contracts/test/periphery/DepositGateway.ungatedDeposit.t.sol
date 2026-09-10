// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {Errors} from "@periphery/Errors.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

contract DepositGatewayUngatedDepositTest is OxidePortalBase {
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;

  address internal attacker = makeAddr("attacker");

  function setUp() public override {
    super.setUp();
    _initialize();
  }

  function _depositAs(uint256 amount, uint256 fee) internal returns (int256 gatewayDelta, int256 callerDelta) {
    underlying.mint(attacker, amount);
    uint256 gatewayBefore = underlying.balanceOf(address(gateway));
    uint256 callerBefore = underlying.balanceOf(attacker);

    vm.startPrank(attacker);
    underlying.approve(address(gateway), amount);
    gateway.relayedDeposit(address(underlying), attacker, amount, RECIPIENT_HASH, fee);
    vm.stopPrank();

    gatewayDelta = int256(underlying.balanceOf(address(gateway))) - int256(gatewayBefore);
    callerDelta = int256(underlying.balanceOf(attacker)) - int256(callerBefore);
  }

  function test_GivenAnyFee_ThenTheGatewayNetsZeroAndTheCallerIsOutOfPocket() external {
    uint256[5] memory fees = [uint256(0), 1, DEPOSIT_FEE, DEPOSIT_AMOUNT / 2, DEPOSIT_AMOUNT - 1];
    for (uint256 i = 0; i < fees.length; i++) {
      (int256 gatewayDelta, int256 callerDelta) = _depositAs(DEPOSIT_AMOUNT, fees[i]);
      console2.log("fee", fees[i]);
      console2.logInt(callerDelta);
      assertEq(gatewayDelta, int256(0), "the gateway must keep nothing and lose nothing");
      assertEq(callerDelta, -int256(DEPOSIT_AMOUNT - fees[i]), "the caller must be out of pocket by the bridged part");
    }
  }

  function test_GivenAFeeJustUnderTheDeposit_ThenTheGatewayStillPaysOutNoMoreThanItTookIn() external {
    (int256 gatewayDelta, int256 callerDelta) = _depositAs(DEPOSIT_AMOUNT, DEPOSIT_AMOUNT - 1);

    assertEq(gatewayDelta, int256(0), "the gateway must net zero even at the maximum fee");
    assertEq(callerDelta, -int256(1), "one wei bridged, the rest returned as the fee");
  }

  function test_GivenAFeeEqualToTheDeposit_ThenItReverts() external {
    underlying.mint(attacker, DEPOSIT_AMOUNT);
    vm.startPrank(attacker);
    underlying.approve(address(gateway), DEPOSIT_AMOUNT);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.DepositGateway__DepositBelowFee.selector, DEPOSIT_AMOUNT, DEPOSIT_AMOUNT)
    );
    gateway.relayedDeposit(address(underlying), attacker, DEPOSIT_AMOUNT, RECIPIENT_HASH, DEPOSIT_AMOUNT);
    vm.stopPrank();
  }

  function test_GivenADonatedBalance_ThenNoFeeReachesIt() external {
    uint256 donation = 500 ether;
    underlying.mint(address(gateway), donation);

    uint256[4] memory fees = [uint256(0), DEPOSIT_FEE, DEPOSIT_AMOUNT / 2, DEPOSIT_AMOUNT - 1];
    for (uint256 i = 0; i < fees.length; i++) {
      (, int256 callerDelta) = _depositAs(DEPOSIT_AMOUNT, fees[i]);
      assertEq(underlying.balanceOf(address(gateway)), donation, "the donation must be untouched");
      assertLt(callerDelta, int256(0), "the caller must still be out of pocket");
    }
  }

  function test_GivenASweep_ThenTheGatewaysFeeAndTheManagersQuoteAreTheSameNumber() external {
    DepositSIPA sipa = DepositSIPA(
      sipaFactory.deploySIPA(
        address(depositSIPAImplementation),
        keccak256(abi.encode(RECIPIENT_HASH)),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        true
      )
    );
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    uint256 quoted = ISIPA(address(sipa)).depositFee();
    assertEq(quoted, depositSIPAImplementation.DEPOSIT_FEE(), "the clone reports its implementation's fee");

    address relayerAddr = makeAddr("sweepRelayer");
    uint256 portalBefore = underlying.balanceOf(address(portal));
    sipa.sweep(address(underlying), relayerAddr, abi.encode(RECIPIENT_HASH), "");

    assertEq(underlying.balanceOf(relayerAddr), quoted, "the gateway charged exactly the fee the manager quotes");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - quoted, "and bridged the rest");
  }

  function test_GivenTheUngatedPortal_ThenItAlreadyAllowsEverythingTheGatewayDoes() external {
    uint256 amount = 10 ether;

    underlying.mint(attacker, amount);
    vm.startPrank(attacker);
    underlying.approve(address(portal), amount);
    (,, uint256 direct) = portal.deposit(RECIPIENT_HASH, amount);
    vm.stopPrank();

    underlying.mint(attacker, amount);
    vm.startPrank(attacker);
    underlying.approve(address(gateway), amount);
    (,, uint256 viaGateway) = gateway.relayedDeposit(address(underlying), attacker, amount, RECIPIENT_HASH, DEPOSIT_FEE);
    vm.stopPrank();

    console2.log("credited direct", direct, "via gateway", viaGateway);
    assertEq(direct, amount - portal.FPC_FUNDING_CUT(), "the portal credits the whole deposit less its cut");
    assertEq(viaGateway, direct - DEPOSIT_FEE, "the gateway route credits strictly less: it skims the fee first");
  }
}
