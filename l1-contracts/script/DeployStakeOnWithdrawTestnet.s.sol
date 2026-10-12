// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideScript} from "./OxideScript.sol";
import {console} from "forge-std/console.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {FixedRateSwapper} from "@periphery/experiments/stake/FixedRateSwapper.sol";
import {StakeEscrowFactory} from "@periphery/experiments/stake/StakeEscrowFactory.sol";
import {StakeRoute} from "@periphery/experiments/stake/StakeTypes.sol";
import {IStakeSwapper} from "@periphery/experiments/stake/interfaces/IStakeSwapper.sol";

contract DeployStakeOnWithdrawTestnet is OxideScript {
  function run()
    external
    returns (FixedRateSwapper buySwapper, FixedRateSwapper sellSwapper, StakeEscrowFactory factory)
  {
    IOxidePortal portal = IOxidePortal(_envAddress("OXIDE_PORTAL"));
    IERC4626 vault = IERC4626(_envAddress("OXIDE_STAKE_VAULT"));
    uint256 buyRate = _envUint("OXIDE_STAKE_BUY_RATE");
    uint256 sellRate = _envUint("OXIDE_STAKE_SELL_RATE");

    vm.startBroadcast();
    address swapperOwner = _envOr("OXIDE_STAKE_SWAPPER_OWNER", msg.sender);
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
