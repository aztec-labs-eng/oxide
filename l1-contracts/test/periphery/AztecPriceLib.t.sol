// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {ETH_PER_FEE_ASSET_PRECISION} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {AztecPriceLib} from "@periphery/AztecPriceLib.sol";
import {ChainlinkLib} from "@periphery/ChainlinkLib.sol";
import {MockCheckpointRollup} from "@test/fixtures/MockCheckpointRollup.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

contract AztecPriceLibTest is Test {
  uint256 internal constant USD = 45e18;
  uint256 internal constant AZTEC = 3000e18;
  uint256 internal constant ETH_USD = 3000e8;
  uint256 internal constant ETH_PER_AZTEC = 5_000_000;
  uint256 internal constant LATEST_CHECKPOINT = 500;
  uint256 internal constant MAX_CHECKPOINT_AGE = 15 minutes;
  uint256 internal constant HEARTBEAT = 1 hours;
  uint256 internal constant MAX_FEED_AGE = HEARTBEAT + ChainlinkLib.HEARTBEAT_GRACE;
  uint256 internal constant NO_PRICE = AztecPriceLib.NO_PRICE;

  MockCheckpointRollup internal rollup;
  MockV3Aggregator internal feed;

  function setUp() public {
    vm.warp(1_800_000_000);
    feed = new MockV3Aggregator(8, int256(ETH_USD));
    rollup = new MockCheckpointRollup(IERC20(address(0)));
    rollup.setLatestCheckpoint(LATEST_CHECKPOINT, ETH_PER_AZTEC, block.timestamp);
  }

  function test_freshAztecPriceInEth_returnsThePriceOfTheLatestCheckpoint() public view {
    assertEq(AztecPriceLib.freshAztecPriceInEth(IRollup(address(rollup)), MAX_CHECKPOINT_AGE), ETH_PER_AZTEC);
  }

  function test_freshAztecPriceInEth_acceptsACheckpointAtTheMaxAge() public {
    vm.warp(block.timestamp + MAX_CHECKPOINT_AGE);
    assertEq(AztecPriceLib.freshAztecPriceInEth(IRollup(address(rollup)), MAX_CHECKPOINT_AGE), ETH_PER_AZTEC);
  }

  function test_freshAztecPriceInEth_rejectsACheckpointOlderThanTheMaxAge() public {
    vm.warp(block.timestamp + MAX_CHECKPOINT_AGE + 1);
    assertEq(AztecPriceLib.freshAztecPriceInEth(IRollup(address(rollup)), MAX_CHECKPOINT_AGE), NO_PRICE);
  }

  function test_freshAztecPriceInEth_rejectsAZeroPrice() public {
    rollup.setLatestCheckpoint(LATEST_CHECKPOINT, 0, block.timestamp);
    assertEq(AztecPriceLib.freshAztecPriceInEth(IRollup(address(rollup)), MAX_CHECKPOINT_AGE), NO_PRICE);
  }

  function test_usdToAztec_isTheValueInAztec() public view {
    assertEq(AztecPriceLib.usdToAztec(_config(), USD, Math.Rounding.Floor), AZTEC);
    assertEq(AztecPriceLib.usdToAztec(_config(), USD, Math.Rounding.Ceil), AZTEC);
  }

  function test_usdToAztec_roundsInTheGivenDirection() public {
    rollup.setLatestCheckpoint(LATEST_CHECKPOINT, 5_839_016, block.timestamp);
    assertEq(AztecPriceLib.usdToAztec(_config(), USD, Math.Rounding.Floor), 2_568_925_997_120_062_695_495);
    assertEq(AztecPriceLib.usdToAztec(_config(), USD, Math.Rounding.Ceil), 2_568_925_997_120_062_695_496);
  }

  function test_aztecToUsd_isTheValueInUsd() public view {
    assertEq(AztecPriceLib.aztecToUsd(_config(), AZTEC, Math.Rounding.Floor), USD);
    assertEq(AztecPriceLib.aztecToUsd(_config(), AZTEC, Math.Rounding.Ceil), USD);
  }

  function test_aztecToUsd_roundsInTheGivenDirection() public view {
    assertEq(AztecPriceLib.aztecToUsd(_config(), 1e18 + 1, Math.Rounding.Floor), 0.015e18);
    assertEq(AztecPriceLib.aztecToUsd(_config(), 1e18 + 1, Math.Rounding.Ceil), 0.015e18 + 1);
  }

  function test_conversions_scaleByTheFeedDecimals() public {
    feed = new MockV3Aggregator(18, int256(ETH_USD * 1e10));
    assertEq(AztecPriceLib.usdToAztec(_config(), USD, Math.Rounding.Ceil), AZTEC);
    assertEq(AztecPriceLib.aztecToUsd(_config(), AZTEC, Math.Rounding.Floor), USD);
  }

  function test_conversions_haveNoPriceOnAStaleCheckpoint() public {
    vm.warp(block.timestamp + MAX_CHECKPOINT_AGE + 1);
    feed.setUpdatedAt(block.timestamp);
    _assertNoPrice();
  }

  function test_conversions_haveNoPriceOnAStaleFeed() public {
    feed.setUpdatedAt(block.timestamp - MAX_FEED_AGE - 1);
    _assertNoPrice();
  }

  function test_conversions_haveNoPriceOnAnInvalidEthPrice() public {
    feed.setAnswer(0);
    _assertNoPrice();
  }

  function test_conversions_haveNoPriceWhenTheFeedReverts() public {
    vm.mockCallRevert(address(feed), abi.encodeCall(AggregatorV3Interface.latestRoundData, ()), "No access");
    _assertNoPrice();
  }

  function testFuzz_usdToAztec_roundsTheValueInTheGivenDirection(uint256 _ethPerAztec, uint256 _ethUsd, uint256 _usd)
    public
  {
    uint256 aztecPriceInUsd = _setPrices(_ethPerAztec, _ethUsd);
    _usd = bound(_usd, 1, 1e30);
    uint256 usdValue = _usd * _precision();
    uint256 floor = AztecPriceLib.usdToAztec(_config(), _usd, Math.Rounding.Floor);
    uint256 ceil = AztecPriceLib.usdToAztec(_config(), _usd, Math.Rounding.Ceil);
    assertLe(floor * aztecPriceInUsd, usdValue);
    assertGt((floor + 1) * aztecPriceInUsd, usdValue);
    assertGe(ceil * aztecPriceInUsd, usdValue);
    assertLt((ceil - 1) * aztecPriceInUsd, usdValue);
  }

  function testFuzz_aztecToUsd_roundsTheValueInTheGivenDirection(uint256 _ethPerAztec, uint256 _ethUsd, uint256 _aztec)
    public
  {
    uint256 aztecPriceInUsd = _setPrices(_ethPerAztec, _ethUsd);
    _aztec = bound(_aztec, 1, 1e30);
    uint256 aztecValue = _aztec * aztecPriceInUsd;
    uint256 floor = AztecPriceLib.aztecToUsd(_config(), _aztec, Math.Rounding.Floor);
    uint256 ceil = AztecPriceLib.aztecToUsd(_config(), _aztec, Math.Rounding.Ceil);
    assertLe(floor * _precision(), aztecValue);
    assertGt((floor + 1) * _precision(), aztecValue);
    assertGe(ceil * _precision(), aztecValue);
    assertLt((ceil - 1) * _precision(), aztecValue);
  }

  function testFuzz_roundTrip_isWithinTheValueOfOneAztecWei(uint256 _ethPerAztec, uint256 _ethUsd, uint256 _usd)
    public
  {
    _setPrices(_ethPerAztec, _ethUsd);
    _usd = bound(_usd, 1, 1e30);
    uint256 oneAztecWeiInUsd = AztecPriceLib.aztecToUsd(_config(), 1, Math.Rounding.Ceil);

    uint256 up = AztecPriceLib.aztecToUsd(
      _config(), AztecPriceLib.usdToAztec(_config(), _usd, Math.Rounding.Ceil), Math.Rounding.Floor
    );
    assertGe(up, _usd);
    assertLe(up, _usd + oneAztecWeiInUsd);

    uint256 down = AztecPriceLib.aztecToUsd(
      _config(), AztecPriceLib.usdToAztec(_config(), _usd, Math.Rounding.Floor), Math.Rounding.Ceil
    );
    assertLe(down, _usd);
    assertGe(down + oneAztecWeiInUsd, _usd);
  }

  function _setPrices(uint256 _ethPerAztec, uint256 _ethUsd) internal returns (uint256 aztecPriceInUsd) {
    _ethPerAztec = bound(_ethPerAztec, 100, 1e14);
    _ethUsd = bound(_ethUsd, 1e8, 1e13);
    rollup.setLatestCheckpoint(LATEST_CHECKPOINT, _ethPerAztec, block.timestamp);
    feed.setAnswer(int256(_ethUsd));
    aztecPriceInUsd = _ethPerAztec * _ethUsd;
  }

  function _assertNoPrice() internal view {
    assertEq(AztecPriceLib.usdToAztec(_config(), USD, Math.Rounding.Ceil), NO_PRICE);
    assertEq(AztecPriceLib.usdToAztec(_config(), USD, Math.Rounding.Floor), NO_PRICE);
    assertEq(AztecPriceLib.aztecToUsd(_config(), AZTEC, Math.Rounding.Ceil), NO_PRICE);
    assertEq(AztecPriceLib.aztecToUsd(_config(), AZTEC, Math.Rounding.Floor), NO_PRICE);
  }

  function _precision() internal view returns (uint256 precision) {
    precision = ETH_PER_FEE_ASSET_PRECISION * 10 ** feed.decimals();
  }

  function _config() internal view returns (AztecPriceLib.Config memory config) {
    config = AztecPriceLib.Config({
      rollup: IRollup(address(rollup)),
      maxCheckpointAge: MAX_CHECKPOINT_AGE,
      ethUsdFeed: AggregatorV3Interface(address(feed)),
      ethUsdHeartbeat: HEARTBEAT,
      ethPriceInUsdPrecision: 10 ** feed.decimals()
    });
  }
}
