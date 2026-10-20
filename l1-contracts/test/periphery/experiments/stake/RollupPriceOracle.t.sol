// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {OracleRateSwapper} from "@periphery/experiments/stake/OracleRateSwapper.sol";
import {RollupPriceOracle} from "@periphery/experiments/stake/RollupPriceOracle.sol";
import {StakeErrors} from "@periphery/experiments/stake/StakeErrors.sol";
import {IFeeAssetPriced} from "@periphery/experiments/stake/interfaces/IFeeAssetPriced.sol";
import {IStakePriceOracle} from "@periphery/experiments/stake/interfaces/IStakePriceOracle.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {MockFeeAssetRollup} from "@test/periphery/experiments/stake/mocks/MockFeeAssetRollup.sol";

contract RollupPriceOracleTest is Test {
  MockFeeAssetRollup internal rollup;
  MockV3Aggregator internal feed;
  RollupPriceOracle internal oracle;

  function setUp() public {
    vm.warp(1_770_000_000);
    rollup = new MockFeeAssetRollup(7_745_398);
    feed = new MockV3Aggregator(8, 3000e8);
    feed.setUpdatedAt(block.timestamp);
    oracle = new RollupPriceOracle(IFeeAssetPriced(address(rollup)), AggregatorV3Interface(address(feed)), 3 hours);
  }

  function test_PricesTheAssetFromTheRollupAndEthFromTheFeed() external view {
    assertEq(oracle.assetToDai(1e18), (7_745_398 * 1e6 * 3000e18) / 1e18);
    assertEq(oracle.ethToDai(1e18), 3000e18);
  }

  function test_RefusesAStaleFeed() external {
    vm.warp(block.timestamp + 3 hours + 1);
    vm.expectPartialRevert(StakeErrors.RollupPriceOracle__StaleFeed.selector);
    oracle.assetToDai(1e18);
  }

  function test_RefusesANonPositiveAnswer() external {
    feed.setAnswer(0);
    vm.expectPartialRevert(StakeErrors.RollupPriceOracle__BadAnswer.selector);
    oracle.ethToDai(1e18);
  }

  function test_OracleRateSwapperSellsAndBuysAtTheOraclePrice() external {
    TestERC20 dai = new TestERC20("DAI", "DAI", address(this));
    TestERC20 aztec = new TestERC20("AZTEC", "AZTEC", address(this));
    OracleRateSwapper sell = new OracleRateSwapper(
      IERC20(address(aztec)), IERC20(address(dai)), IStakePriceOracle(address(oracle)), true, address(this)
    );
    OracleRateSwapper buy = new OracleRateSwapper(
      IERC20(address(dai)), IERC20(address(aztec)), IStakePriceOracle(address(oracle)), false, address(this)
    );
    uint256 price = oracle.assetToDai(1e18);
    assertEq(sell.quote(2e18), oracle.assetToDai(2e18));
    assertEq(buy.quote(price), 1e18);
    dai.mint(address(sell), 1e24);
    vm.expectPartialRevert(StakeErrors.OracleRateSwapper__InsufficientOutput.selector);
    sell.swap(1e18, price + 1, address(this));
    sell.swap(1e18, price, address(this));
    assertEq(dai.balanceOf(address(this)), price);
  }

  function test_OracleRateSwapperRefusesMainnet() external {
    vm.chainId(1);
    vm.expectRevert(StakeErrors.OracleRateSwapper__TestnetOnly.selector);
    new OracleRateSwapper(
      IERC20(address(1)), IERC20(address(2)), IStakePriceOracle(address(oracle)), true, address(this)
    );
  }
}
