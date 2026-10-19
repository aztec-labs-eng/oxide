// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {IUniswapV2Pair} from "@uniswap/v2-core/contracts/interfaces/IUniswapV2Pair.sol";
import {SwapExecutor} from "@periphery/swap_on_withdraw_feature/SwapExecutor.sol";

contract DeploySwapOnWithdraw is Script {
  IERC20 internal constant DAI = IERC20(0x6B175474E89094C44Da98b954EedeAC495271d0F);
  address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
  address internal constant USDT = 0xdAC17F958D2ee523a2206206994597C13D831ec7;
  address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
  IUniversalRouter internal constant UNISWAP_UNIVERSAL_ROUTER =
    IUniversalRouter(0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af);
  ICurve3Pool internal constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);
  AggregatorV3Interface internal constant ETH_USD_FEED =
    AggregatorV3Interface(0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419);
  IUniswapV2Pair internal constant UNISWAP_V2_DAI_WETH_PAIR =
    IUniswapV2Pair(0xA478c2975Ab1Ea89e8196811F51A7B7Ade33eB11);

  function run(IOxidePortal portal, uint256 fee, address feeBeneficiary) external returns (SwapExecutor executor) {
    require(address(portal.UNDERLYING()) == address(DAI), "portal underlying is not DAI");
    vm.startBroadcast();
    executor = new SwapExecutor(
      address(portal),
      fee,
      feeBeneficiary,
      USDC,
      USDT,
      WETH,
      UNISWAP_UNIVERSAL_ROUTER,
      THREE_POOL,
      ETH_USD_FEED,
      UNISWAP_V2_DAI_WETH_PAIR
    );
    vm.stopBroadcast();

    console.log("SwapExecutor", address(executor));
    console.log("  portal    ", address(portal));
    console.log("  fee       ", fee);
    console.log("  fee beneficiary", feeBeneficiary);
  }
}
