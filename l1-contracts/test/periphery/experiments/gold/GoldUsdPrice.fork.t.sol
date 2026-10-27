// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {GoldUsdPrice} from "@periphery/experiments/gold/GoldUsdPrice.sol";
import {MockPortal} from "@test/mocks/MockPortal.sol";

contract GoldUsdPriceForkTest is Test {
  uint256 internal constant FORK_BLOCK = 26_281_290;
  IERC20Metadata internal constant XAUT = IERC20Metadata(0x68749665FF8D2d112Fa859AA293F07A622782F38);
  AggregatorV3Interface internal constant XAU_USD = AggregatorV3Interface(0x214eD9Da11D2fbe465a6fc601a91E62EbEc1a0D6);
  address internal constant HOLDER = 0x6546055f46e866a4B9a4A13e81273e3152BAE5dA;
  address internal constant RECIPIENT = address(0xBEEF);

  bool internal live;
  GoldUsdPrice internal price;

  function setUp() external {
    string memory rpc = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
    if (bytes(rpc).length == 0) {
      console2.log("MAINNET_FORK_RPC_URL is not set, so the gold fork test is skipped.");
      return;
    }
    live = true;
    vm.createSelectFork(rpc, FORK_BLOCK);
    MockPortal portal = new MockPortal(IERC20(address(XAUT)), 1);
    price = new GoldUsdPrice(IOxidePortal(address(portal)), XAU_USD, 4 days);
  }

  function test_GivenXaut_ThenItHasSixDecimals() external view {
    if (!live) return;
    assertEq(XAUT.decimals(), 6);
    assertEq(price.TOKEN_DECIMALS(), 6);
  }

  function test_GivenAXautTransfer_ThenTheRecipientGetsTheWholeAmount() external {
    if (!live) return;
    uint256 amount = 1000;
    uint256 before = XAUT.balanceOf(RECIPIENT);
    vm.prank(HOLDER);
    require(XAUT.transfer(RECIPIENT, amount));
    assertEq(XAUT.balanceOf(RECIPIENT) - before, amount);
  }

  function test_GivenTheXauUsdFeed_ThenItPricesOneTroyOunce() external view {
    if (!live) return;
    assertEq(XAU_USD.decimals(), 8);
    (uint256 usd, uint256 updatedAt) = price.usdPerToken();
    assertEq(usd, 4010.58e18);
    assertEq(updatedAt, 1_793_041_319);
    assertEq(price.usdValue(1e6), usd);
  }
}
