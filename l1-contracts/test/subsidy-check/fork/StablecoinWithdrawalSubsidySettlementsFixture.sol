// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20 as IERC20Oz} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {StablecoinWithdrawalSubsidy} from "@periphery/StablecoinWithdrawalSubsidy.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {
  StablecoinWithdrawalSubsidyGasRowsFixture
} from "@test/subsidy-check/fork/StablecoinWithdrawalSubsidyGasRowsFixture.sol";
import {RelayerCoverRule} from "@test/subsidy-check/fork/RelayerCoverRule.sol";
import {StablecoinWithdrawalSubsidyHarness} from "@test/subsidy-check/subsidies/SubsidyHarnesses.sol";
import {SubsidyMath} from "@test/subsidy-check/subsidies/SubsidySetup.sol";

interface IShares {
  function convertToAssets(uint256 _shares) external view returns (uint256);
}

abstract contract StablecoinWithdrawalSubsidySettlementsFixture is StablecoinWithdrawalSubsidyGasRowsFixture {
  uint256 internal constant BASE_FEE = 5 gwei;
  uint256 internal constant TIP = OxideConstants.MAX_PRIORITY_FEE_WEI;
  uint256 internal constant CORNER_USD_PER_ETH = 5000e8;
  uint256 internal constant FEED_TO_TOKEN_WEI = 1e10;
  uint256 internal constant PRICED_GAS_PRICE_STEP = 0.01 gwei;

  struct Settlement {
    uint256 tip;
    uint256 ceiling;
    uint256 priced;
    uint256 cap;
    uint256 potBefore;
    uint256 gasPrice;
    uint256 escalations;
    uint256 simulatedPayout;
    uint256 zeroCoverGas;
    uint256 zeroCoverGross;
    uint256 zeroCoverRefund;
    uint256 simulatedGas;
    uint256 confirmationLimit;
    uint256 gasToCover;
    uint256 tokenWeiPerEth;
    uint256 quoted;
    bool sent;
    uint256 payout;
  }

  struct Corner {
    uint256 chainCover;
    uint256 chainPriced;
    uint256 subsidy;
    uint256 payout;
    uint256 required;
  }

  mapping(string row => StablecoinWithdrawalSubsidyHarness quote) internal quotes;

  function setUp() public virtual override {
    super.setUp();
    for (uint256 i = 0; i < stagedRows.length; i++) {
      Row memory r = rows[stagedRows[i]];
      StablecoinWithdrawalSubsidy.Pricing memory pricing = _seedPricing(_tokenName(r.token));
      vm.prank(OWNER);
      r.subsidy.setPricing(pricing);
      StablecoinWithdrawalSubsidyHarness quote = new StablecoinWithdrawalSubsidyHarness(
        OWNER, IERC20Oz(address(r.token)), address(r.portal), address(r.executor), CHAINLINK_ETH_USD
      );
      vm.prank(OWNER);
      quote.setPricing(pricing);
      deal(address(r.token), address(quote), POT);
      quotes[r.name] = quote;
    }
    vm.fee(BASE_FEE);
    vm.txGasPrice(BASE_FEE + TIP);
  }

  function _seedPricing(string memory _bridge) internal view returns (StablecoinWithdrawalSubsidy.Pricing memory) {
    string memory json = _bridgeSeed(_bridge);
    return StablecoinWithdrawalSubsidy.Pricing({
      startPriceWei: vm.parseJsonUint(json, ".policies.pricing.withdrawalSubsidyStartPriceWei"),
      maxSubsidy: vm.parseJsonUint(json, ".policies.pricing.maxSubsidyPerWithdrawal")
    });
  }

  function _payload(Row memory _r) internal pure returns (bytes memory) {
    return abi.encodePacked(_r.route, _r.recipient, uint128(_r.daiForGas), uint128(0), bytes32(0), uint128(0));
  }

  function _mockCornerFeed() internal {
    vm.mockCall(
      address(CHAINLINK_ETH_USD),
      abi.encodeWithSelector(AggregatorV3Interface.latestRoundData.selector),
      abi.encode(uint80(1), int256(CORNER_USD_PER_ETH), block.timestamp, block.timestamp, uint80(1))
    );
  }

  function _cornerTip(Row memory _r) internal returns (uint256 tip, uint256 ceiling) {
    StablecoinWithdrawalSubsidyHarness quote = quotes[_r.name];
    _mockCornerFeed();
    uint256 tokenWeiPerEth = quote.exposedTokenWeiPerEth();
    ceiling = quote.exposedRouteGasCeiling(_payload(_r));
    uint256 cost = SubsidyMath.required(ceiling, BASE_FEE + TIP, tokenWeiPerEth);
    uint256 paid = quote.exposedQuote(ceiling, tokenWeiPerEth);
    vm.clearMockedCalls();
    tip = cost > paid ? cost - paid : 0;
    assertGt(tip, 0, "the subsidy alone pays the ceiling at the corner, so the corner does not test the tip");
  }

  function _cornerQuote(Row memory _r, uint256 _priced) internal returns (uint256 subsidy) {
    StablecoinWithdrawalSubsidyHarness quote = quotes[_r.name];
    _mockCornerFeed();
    subsidy = quote.exposedQuote(_priced, quote.exposedTokenWeiPerEth());
    vm.clearMockedCalls();
  }

  function _ethUsd18() internal view returns (uint256) {
    (, int256 usdPerEth,,,) = CHAINLINK_ETH_USD.latestRoundData();
    return uint256(usdPerEth) * FEED_TO_TOKEN_WEI;
  }

  function _tokenUsd18(IERC20 _token) internal view returns (uint256) {
    return address(_token) == address(SUSDS) ? IShares(address(SUSDS)).convertToAssets(1e18) : 1e18;
  }

  function _measurePriced(
    Row memory _r,
    bytes memory _inner,
    address _relayer,
    uint256 _startPriceWei,
    uint256 _snapshot
  ) internal returns (uint256 priced) {
    uint256 price = _startPriceWei + PRICED_GAS_PRICE_STEP;
    vm.fee(price);
    vm.txGasPrice(price);
    (bool ok,,) = _send(_relayer, _r, _outer(_r, _inner, 0, 0, 0), RelayerCoverRule.SIMULATION_GAS_LIMIT);
    require(ok, "the relay at the start price reverted");
    priced = _recoverPricedGas(lastPaid, PRICED_GAS_PRICE_STEP);
    vm.revertToState(_snapshot);
    vm.fee(BASE_FEE);
    vm.txGasPrice(BASE_FEE + TIP);
  }

  function _readBeforeTheRelay(Row memory _r, Settlement memory _s) internal returns (uint256 startPriceWei) {
    uint256 snapshot = vm.snapshotState();
    (_s.tip, _s.ceiling) = _cornerTip(_r);
    (startPriceWei, _s.cap) = _r.subsidy.$pricing();
    _s.potBefore = _r.token.balanceOf(address(_r.subsidy));
    _s.tokenWeiPerEth = RelayerCoverRule.tokenWeiPerEth(_ethUsd18(), 18, _tokenUsd18(_r.token));
    _s.gasPrice = tx.gasprice;
    vm.revertToState(snapshot);
  }

  function _quote(string memory _row, address _relayer)
    internal
    returns (Row memory r, Settlement memory s, bytes memory inner)
  {
    r = rows[_row];
    uint256 startPriceWei = _readBeforeTheRelay(r, s);
    inner = _withdrawCall(r, s.tip);
    uint256 snapshot = vm.snapshotState();
    s.priced = _measurePriced(r, inner, _relayer, startPriceWei, snapshot);
    _simulate(r, s, inner, _relayer, snapshot);
    s.quoted = RelayerCoverRule.quotedGasCost(s.gasToCover, s.gasPrice, s.tokenWeiPerEth);
  }

  function _simulate(Row memory _r, Settlement memory _s, bytes memory _inner, address _relayer, uint256 _snapshot)
    internal
  {
    bool ok;
    (ok, _s.simulatedPayout, _s.zeroCoverGas) =
      _send(_relayer, _r, _outer(_r, _inner, 0, 0, 0), RelayerCoverRule.SIMULATION_GAS_LIMIT);
    require(ok, "the payout simulation reverted");
    _s.zeroCoverGross = lastGross;
    _s.zeroCoverRefund = lastRelayRefund;
    vm.revertToState(_snapshot);

    bytes memory withPayout = _outer(_r, _inner, _s.simulatedPayout, 0, 0);
    (ok,, _s.simulatedGas) = _send(_relayer, _r, withPayout, RelayerCoverRule.SIMULATION_GAS_LIMIT);
    require(ok, "the gas simulation reverted");
    vm.revertToState(_snapshot);

    _s.confirmationLimit = RelayerCoverRule.confirmationLimit(_s.simulatedGas);
    (ok,,) = _send(_relayer, _r, withPayout, _s.confirmationLimit);
    vm.revertToState(_snapshot);
    while (!ok) {
      require(_s.confirmationLimit < RelayerCoverRule.SIMULATION_GAS_LIMIT, "no gas limit confirms the relay");
      _s.confirmationLimit = Math.min(2 * _s.confirmationLimit, RelayerCoverRule.SIMULATION_GAS_LIMIT);
      _s.escalations++;
      (ok,,) = _send(_relayer, _r, withPayout, _s.confirmationLimit);
      vm.revertToState(_snapshot);
    }
    _s.gasToCover = RelayerCoverRule.gasToCover(_s.simulatedGas, RelayerCoverRule.submissionLimit(_s.confirmationLimit));
  }

  function _submit(Row memory _r, Settlement memory _s, bytes memory _inner, address _relayer) internal {
    bytes memory submitted = _outer(_r, _inner, 0, _s.gasToCover, _s.tokenWeiPerEth);
    bool ok;
    (ok, _s.payout,) = _send(_relayer, _r, submitted, RelayerCoverRule.submissionLimit(_s.confirmationLimit));
    assertTrue(ok, "the executor refuses the relayer's transaction");
    _s.sent = true;
  }

  function _settle(string memory _row, address _relayer) internal returns (Row memory r, Settlement memory s) {
    bytes memory inner;
    (r, s, inner) = _quote(_row, _relayer);
    if (s.simulatedPayout >= s.quoted) {
      _submit(r, s, inner, _relayer);
    }
  }

  function _logSettlement(string memory _row, Settlement memory s) internal pure {
    console2.log("settlement", _row);
    console2.log("  zero-cover gas", s.zeroCoverGas, "simulated gas", s.simulatedGas);
    console2.log("  gas to cover", s.gasToCover, "quoted", s.quoted);
    console2.log("  simulated payout", s.simulatedPayout, "payout", s.payout);
    console2.log("  zero-cover gross", s.zeroCoverGross, "zero-cover refund", s.zeroCoverRefund);
    console2.log("  confirmation limit", s.confirmationLimit, "escalations", s.escalations);
    console2.log("  fork priced", s.priced, "corner tip", s.tip);
    console2.log("  route ceiling", s.ceiling);
  }

  function _assertSettles(string memory _row) internal returns (Row memory r, Settlement memory s) {
    (r, s) = _settle(_row, gasRelayer);
    _logSettlement(_row, s);
    assertEq(s.escalations, 0, "the relayer's first gas limit does not confirm, so it raises the limit");
    _assertSent(s);
  }

  function _assertSent(Settlement memory _s) internal pure {
    assertTrue(_s.sent, "the relayer defers this flow at the fork's ETH price");
    assertGe(_s.simulatedPayout, _s.quoted + 1, "the payout does not clear the relayer's cost by 1 token-wei");
    assertGe(_s.payout, _s.quoted + 1, "the submitted payout does not clear the relayer's cost by 1 token-wei");
  }

  function _corner(Row memory _r, Settlement memory _s) internal returns (Corner memory c) {
    string memory json = vm.readFile(GAS_ROWS);
    c.chainCover = Math.max(_s.zeroCoverGas + vm.parseJsonUint(json, ".relayerCalldataPadding"), _s.gasToCover);
    c.chainPriced = _s.priced;
    console2.log("  chain cover", c.chainCover, "chain priced", c.chainPriced);
    _assertInsideTheGasRow(_r.name, json, c);
    c.subsidy = _cornerQuote(_r, c.chainPriced);
    assertGt(c.subsidy, 0, "no subsidy at the corner: the corner pays on another path than the measurement");
    c.payout = _s.tip + c.subsidy;
    c.required =
      RelayerCoverRule.quotedGasCost(c.chainCover, BASE_FEE + TIP, CORNER_USD_PER_ETH * FEED_TO_TOKEN_WEI) + 1;
    console2.log("  corner payout", c.payout, "corner required", c.required);
  }

  function _assertInsideTheGasRow(string memory _row, string memory _json, Corner memory _c) internal pure {
    string memory key = string.concat(".rows.", _row);
    uint256 unpriced = _c.chainCover > _c.chainPriced ? _c.chainCover - _c.chainPriced : 0;
    assertLe(
      _c.chainCover,
      vm.parseJsonUint(_json, string.concat(key, ".coverGas")),
      string.concat(_row, ": the settlement covers more gas than the coverGas of its row")
    );
    assertLe(
      unpriced,
      vm.parseJsonUint(_json, string.concat(key, ".unpricedGas")),
      string.concat(_row, ": the settlement leaves more gas unpriced than the unpricedGas of its row")
    );
  }

  function _assertLiveAtTheCorner(string memory _row) internal {
    (Row memory r, Settlement memory s) = _assertSettles(_row);
    Corner memory c = _corner(r, s);
    assertGe(c.payout, c.required, "the flow is not live at the target corner on its measured chain gas");
  }

  function _assertShortAtTheCorner(string memory _row, bool _escalates) internal {
    (Row memory r, Settlement memory s) = _settle(_row, gasRelayer);
    _logSettlement(_row, s);
    assertEq(s.escalations > 0, _escalates, "the gap's issue does not state whether the relayer raises its gas limit");
    _assertSent(s);
    Corner memory c = _corner(r, s);
    assertLt(c.payout, c.required, "a known gap is live at the corner: remove it from flows.SETTLEMENT_GAP_FLOWS");
  }

  function _farmingGasPrice(Row memory _r, bytes memory _inner) internal returns (uint256 price, uint256 cap) {
    uint256 startPriceWei;
    (startPriceWei, cap) = _r.subsidy.$pricing();
    uint256 priced = _measurePriced(_r, _inner, holderRelayer, startPriceWei, vm.snapshotState());
    price = startPriceWei + Math.ceilDiv(cap * 1e18, priced * _chainlinkTokenWeiPerEth());
    assertGt(price, TIP, "the farming gas price is below the priority fee");
  }

  function _farmingGain(string memory _row) internal returns (int256 gain, uint256 paid) {
    Row memory r = rows[_row];
    uint256 tokenUsd = _tokenUsd18(r.token);
    uint256 ethUsd = _ethUsd18();
    uint256 txGas;
    uint256 price;
    (paid, txGas, price) = _farmAtTheCapPrice(r);
    uint256 value = paid * tokenUsd / 1e18;
    uint256 cost = txGas * tx.gasprice * ethUsd / 1e18;
    gain = int256(value) - int256(cost);
    console2.log("farming", _row);
    console2.log("  gas price", price, "paid", paid);
    console2.log("  tx gas", txGas, "value", value);
    console2.log("  gas cost", cost);
  }

  function _farmAtTheCapPrice(Row memory _r) internal returns (uint256 paid, uint256 txGas, uint256 price) {
    bytes memory inner = _withdrawCall(_r, RELAYED_WITHDRAWAL_TIP);
    uint256 snapshot = vm.snapshotState();
    uint256 cap;
    (price, cap) = _farmingGasPrice(_r, inner);
    vm.revertToState(snapshot);
    vm.fee(price - TIP);
    vm.txGasPrice(price);
    bool ok;
    (ok,, txGas) = _send(holderRelayer, _r, _outer(_r, inner, 0, 0, 0), RelayerCoverRule.SIMULATION_GAS_LIMIT);
    require(ok, "the farmer's relay reverted");
    paid = lastPaid;
    assertEq(paid, cap, "the farmer's relay at its cap price is not paid the cap");
  }

  function _assertGainsNothing(string memory _row) internal {
    (int256 gain, uint256 paid) = _farmingGain(_row);
    assertGt(paid, 0, "the farmer's relay got no subsidy, so the check tests nothing");
    assertLe(gain, 0, "a relayer that holds the token gains from relaying its own withdrawal");
  }

  function _assertFarms(string memory _row) internal {
    (int256 gain,) = _farmingGain(_row);
    assertGt(gain, 0, "a known farming gap gains nothing: remove it from flows.FARMING_GAP_FLOWS");
  }
}
