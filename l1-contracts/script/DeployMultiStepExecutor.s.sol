// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {IWETH9} from "@uniswap/v4-periphery/src/interfaces/external/IWETH9.sol";
import {MultiStepExecutor} from "@periphery/MultiStepExecutor.sol";
import {CurveAdapter} from "@periphery/adapters/CurveAdapter.sol";
import {MakerPsmAdapter} from "@periphery/adapters/MakerPsmAdapter.sol";
import {UniswapV3Adapter} from "@periphery/adapters/UniswapV3Adapter.sol";
import {WethAdapter} from "@periphery/adapters/WethAdapter.sol";
import {PortalDepositAdapter} from "@periphery/adapters/PortalDepositAdapter.sol";

contract DeployMultiStepExecutor is Script {
  IWETH9 internal constant WETH = IWETH9(0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);
  IUniversalRouter internal constant UNISWAP_UNIVERSAL_ROUTER =
    IUniversalRouter(0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af);

  function run(address _portal, uint256 _fee, address _feeBeneficiary) external returns (MultiStepExecutor executor) {
    vm.startBroadcast();
    executor = new MultiStepExecutor(_portal, _fee, _feeBeneficiary);
    vm.stopBroadcast();

    console.log("MultiStepExecutor", address(executor));
    console.log("  portal         ", _portal);
    console.log("  fee            ", _fee);
    console.log("  fee beneficiary", _feeBeneficiary);
  }

  function deployAdapters()
    external
    returns (
      CurveAdapter curveAdapter,
      MakerPsmAdapter makerPsmAdapter,
      UniswapV3Adapter uniswapV3Adapter,
      WethAdapter wethAdapter,
      PortalDepositAdapter portalDepositAdapter
    )
  {
    vm.startBroadcast();
    curveAdapter = new CurveAdapter();
    makerPsmAdapter = new MakerPsmAdapter();
    uniswapV3Adapter = new UniswapV3Adapter(UNISWAP_UNIVERSAL_ROUTER);
    wethAdapter = new WethAdapter(WETH);
    portalDepositAdapter = new PortalDepositAdapter();
    vm.stopBroadcast();

    console.log("CurveAdapter    ", address(curveAdapter));
    console.log("MakerPsmAdapter ", address(makerPsmAdapter));
    console.log("UniswapV3Adapter", address(uniswapV3Adapter));
    console.log("WethAdapter     ", address(wethAdapter));
    console.log("PortalDepositAdapter", address(portalDepositAdapter));
  }
}
