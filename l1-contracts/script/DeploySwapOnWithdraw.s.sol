// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console} from "forge-std/console.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {IUniswapV2Pair} from "@uniswap/v2-core/contracts/interfaces/IUniswapV2Pair.sol";
import {SwapEscrowFactory} from "@periphery/swap_on_withdraw_feature/SwapEscrowFactory.sol";

import {DefiNetwork, DefiNetworkFile} from "./DefiNetwork.sol";
import {OxideScript} from "./OxideScript.sol";

contract DeploySwapOnWithdraw is OxideScript {
  function run() external returns (SwapEscrowFactory factory) {
    DefiNetwork memory n = DefiNetworkFile.read(_envOr("OXIDE_DEFI_NETWORK", string("mainnet")));
    DefiNetworkFile.requireMatchesChain(n);

    vm.startBroadcast();
    factory = new SwapEscrowFactory(
      IERC20(n.dai),
      n.usdc,
      n.usdt,
      n.weth,
      IUniversalRouter(n.uniswapUniversalRouter),
      ICurve3Pool(n.curveThreePool),
      AggregatorV3Interface(n.ethUsdFeed),
      IUniswapV2Pair(n.uniswapV2DaiWethPair)
    );
    vm.stopBroadcast();

    console.log("SwapEscrowFactory        ", address(factory));
    console.log("  SwapEscrow implementation", factory.IMPLEMENTATION());
  }
}
