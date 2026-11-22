// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {
  StablecoinWithdrawalExecutor,
  LITE_PSM_USDC,
  WETH,
  DAI_WETH_PAIR
} from "@periphery/StablecoinWithdrawalExecutor.sol";
import {StablecoinWithdrawalSubsidy} from "@periphery/StablecoinWithdrawalSubsidy.sol";
import {USDC, USDT} from "@periphery/MainnetAddresses.sol";
import {THREE_POOL} from "@periphery/ThreePoolLib.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {DaiRelayForkFixture} from "@test/fork/DaiRelayForkFixture.sol";
import {PricedExitAssertions} from "@test/periphery/RelayedExit.sol";
import {RelayedWithdrawal} from "@test/periphery/RelayedWithdrawal.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";

interface ILitePsmPocket {
  function pocket() external view returns (address);
}

abstract contract StablecoinWithdrawalSubsidyRouteFixture is
  DaiRelayForkFixture,
  RelayedWithdrawal,
  PricedExitAssertions
{
  uint8 internal constant ROUTE_USDC = 0;
  uint8 internal constant ROUTE_USDT = 1;
  uint8 internal constant ROUTE_DAI = 2;

  string internal constant GAS_ROWS = "subsidy-check/gas.json";
  uint256 internal constant DEEPEST_WITHDRAWAL_PATH_DEPTH = 20;
  uint256 internal constant GAS_SHARE = 15 ether;
  uint256 internal constant PSM_DUST = 456_789_012_345;
  bytes32 internal constant RECOVERY_COMMITMENT = keccak256("stablecoinWithdrawalSubsidyRoutesRecovery");
  bytes32 internal constant USDC_IMPLEMENTATION_SLOT =
    0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3;

  struct Route {
    uint8 route;
    uint256 daiForGas;
    uint256 relayerTip;
    uint256 extraAmount;
  }

  Route internal route;
  address internal psmPocket;
  address internal usdcImplementation;

  function setUp() public virtual override(OxidePortalBase, DaiRelayForkFixture) {
    stablecoinWithdrawalFee = 0.1 ether;
    DaiRelayForkFixture.setUp();
    stablecoinWithdrawalExecutor = new StablecoinWithdrawalExecutor(
      address(portal), stablecoinWithdrawalFee, WITHDRAWAL_FEE_BENEFICIARY, CHAINLINK_ETH_USD
    );
    stablecoinWithdrawalSubsidy = _newStablecoinWithdrawalSubsidy(stablecoinWithdrawalExecutor, CHAINLINK_ETH_USD);
    _dealDai(address(stablecoinWithdrawalSubsidy), 1_000_000 ether);
    vm.prank(OWNER);
    stablecoinWithdrawalSubsidy.setPricing(
      StablecoinWithdrawalSubsidy.Pricing({startPriceWei: 0, maxSubsidy: 1000 ether})
    );
    _fundRelayAccounts();
    psmPocket = ILitePsmPocket(address(LITE_PSM_USDC)).pocket();
    usdcImplementation = address(uint160(uint256(vm.load(address(USDC), USDC_IMPLEMENTATION_SLOT))));
    vm.fee(RELAY_GAS_PRICE);
    vm.txGasPrice(RELAY_GAS_PRICE);
    RelayerTransaction.requireIsolation();
  }

  function _relayTxGas(bytes memory) internal override returns (uint256) {
    return RelayerTransaction.lastIsolatedTxGas();
  }

  function _relayRoute(string memory _label, uint8 _route, uint256 _daiForGas, uint256 _depth)
    internal
    returns (uint256 txGas, uint256 priced)
  {
    route.route = _route;
    route.daiForGas = _daiForGas;
    route.relayerTip = RELAYED_WITHDRAWAL_TIP;
    return _relayCurrentRoute(_label, _depth);
  }

  function _relayCurrentRoute(string memory _label, uint256 _depth) internal returns (uint256 txGas, uint256 priced) {
    return _relayCurrentRouteTo(_label, makeAddr("routeRecipient"), _depth);
  }

  function _relayCurrentRouteTo(string memory _label, address _recipient, uint256 _depth)
    internal
    returns (uint256 txGas, uint256 priced)
  {
    address recipient = _recipient;
    (txGas, priced) = _relayExit(_relayedWithdrawalCall(recipient, _depth), recipient);
    console2.log(_label, "refund", lastRelayRefund);
    assertTrue(portal.$isWithdrawalSpent(RELAYED_WITHDRAWAL_ID), "the withdrawal lands");
  }

  function _relayUserPayload(WithdrawParams memory p) internal view override returns (bytes memory) {
    uint256 minOut = route.route == ROUTE_DAI ? 0 : 1;
    return abi.encodePacked(
      route.route,
      p.recipient,
      uint128(route.daiForGas),
      uint128(minOut),
      RECOVERY_COMMITMENT,
      uint128(route.relayerTip)
    );
  }

  function _relayedWithdrawalAmount() internal view override returns (uint256) {
    return RELAYED_WITHDRAWAL_AMOUNT + route.extraAmount;
  }

  function _payoutRouteAccounts() internal view override returns (address[] memory accounts) {
    accounts = new address[](8);
    accounts[0] = address(LITE_PSM_USDC);
    accounts[1] = psmPocket;
    accounts[2] = address(USDC);
    accounts[3] = usdcImplementation;
    accounts[4] = address(USDT);
    accounts[5] = address(THREE_POOL);
    accounts[6] = address(WETH);
    accounts[7] = address(DAI_WETH_PAIR);
  }

  function _fund(address _to, uint256 _amount) internal virtual override {
    _dealDai(_to, _amount);
  }

  function _payoutToken() internal view virtual override returns (IERC20) {
    return DAI_TOKEN;
  }

  function _feedAccounts() internal view override returns (address[] memory accounts) {
    accounts = new address[](2);
    accounts[0] = address(CHAINLINK_ETH_USD);
    accounts[1] = chainlinkAggregator;
  }

  function _setupInbox() internal override(OxidePortalBase, DaiRelayForkFixture) {
    DaiRelayForkFixture._setupInbox();
  }

  function _setupOutbox() internal override(OxidePortalBase, DaiRelayForkFixture) {
    DaiRelayForkFixture._setupOutbox();
  }

  function _deployAccountFactory()
    internal
    override(OxidePortalBase, DaiRelayForkFixture)
    returns (IOxideAccountFactory)
  {
    return DaiRelayForkFixture._deployAccountFactory();
  }
}
