// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {FixedRateSwapper} from "@periphery/experiments/stake/FixedRateSwapper.sol";
import {StakeEscrowFactory} from "@periphery/experiments/stake/StakeEscrowFactory.sol";
import {StakeRoute} from "@periphery/experiments/stake/StakeTypes.sol";
import {IStakeSwapper} from "@periphery/experiments/stake/interfaces/IStakeSwapper.sol";

contract DeployStakeOnWithdrawTestnet is Script {
  function run(IOxidePortal portal, IERC4626 vault, uint256 buyRate, uint256 sellRate, address swapperOwner)
    external
    returns (FixedRateSwapper buySwapper, FixedRateSwapper sellSwapper, StakeEscrowFactory factory)
  {
    vm.startBroadcast();
    IERC20 dai = IERC20(address(portal.UNDERLYING()));
    IERC20 asset = IERC20(vault.asset());

    buySwapper = new FixedRateSwapper(dai, asset, buyRate, swapperOwner);
    sellSwapper = new FixedRateSwapper(asset, dai, sellRate, swapperOwner);
    factory = new StakeEscrowFactory(
      StakeRoute({
        dai: dai,
        vault: vault,
        buySwapper: IStakeSwapper(address(buySwapper)),
        sellSwapper: IStakeSwapper(address(sellSwapper)),
        daiPortal: portal
      })
    );
    vm.stopBroadcast();

    console.log("StakeEscrowFactory        ", address(factory));
    console.log("  StakeEscrow implementation", factory.IMPLEMENTATION());
    console.log("  buy swapper (DAI->asset)  ", address(buySwapper));
    console.log("  sell swapper (asset->DAI) ", address(sellSwapper));
    console.log("  vault                     ", address(vault));
    console.log("  portal                    ", address(portal));
  }
}
