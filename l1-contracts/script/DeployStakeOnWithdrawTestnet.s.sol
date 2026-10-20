// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {OracleRateSwapper} from "@periphery/experiments/stake/OracleRateSwapper.sol";
import {RollupPriceOracle} from "@periphery/experiments/stake/RollupPriceOracle.sol";
import {StakeEscrowFactory} from "@periphery/experiments/stake/StakeEscrowFactory.sol";
import {StakeRoute} from "@periphery/experiments/stake/StakeTypes.sol";
import {IFeeAssetPriced} from "@periphery/experiments/stake/interfaces/IFeeAssetPriced.sol";
import {IStakePriceOracle} from "@periphery/experiments/stake/interfaces/IStakePriceOracle.sol";
import {IStakeSwapper} from "@periphery/experiments/stake/interfaces/IStakeSwapper.sol";

contract DeployStakeOnWithdrawTestnet is Script {
  uint256 internal constant FINISH_GAS = 1_500_000;
  uint16 internal constant FINISH_TIP_MARGIN_BPS = 2000;
  uint16 internal constant FINISH_MAX_SLIPPAGE_BPS = 200;

  function run(
    IOxidePortal portal,
    IERC4626 vault,
    IFeeAssetPriced rollup,
    AggregatorV3Interface ethUsdFeed,
    uint256 maxFeedAge,
    address swapperOwner
  )
    external
    returns (
      OracleRateSwapper buySwapper,
      OracleRateSwapper sellSwapper,
      RollupPriceOracle oracle,
      StakeEscrowFactory factory
    )
  {
    vm.startBroadcast();
    IERC20 dai = IERC20(address(portal.UNDERLYING()));
    IERC20 asset = IERC20(vault.asset());

    oracle = new RollupPriceOracle(rollup, ethUsdFeed, maxFeedAge);
    buySwapper = new OracleRateSwapper(dai, asset, IStakePriceOracle(address(oracle)), false, swapperOwner);
    sellSwapper = new OracleRateSwapper(asset, dai, IStakePriceOracle(address(oracle)), true, swapperOwner);
    factory = new StakeEscrowFactory(
      StakeRoute({
        dai: dai,
        vault: vault,
        buySwapper: IStakeSwapper(address(buySwapper)),
        sellSwapper: IStakeSwapper(address(sellSwapper)),
        daiPortal: portal,
        priceOracle: IStakePriceOracle(address(oracle)),
        finishGas: FINISH_GAS,
        finishTipMarginBps: FINISH_TIP_MARGIN_BPS,
        finishMaxSlippageBps: FINISH_MAX_SLIPPAGE_BPS
      })
    );
    vm.stopBroadcast();

    console.log("StakeEscrowFactory        ", address(factory));
    console.log("  StakeEscrow implementation", factory.IMPLEMENTATION());
    console.log("  buy swapper (DAI->asset)  ", address(buySwapper));
    console.log("  sell swapper (asset->DAI) ", address(sellSwapper));
    console.log("  price oracle              ", address(oracle));
    console.log("  vault                     ", address(vault));
    console.log("  portal                    ", address(portal));
  }
}
