// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {FPCFunder} from "./FPCFunder.sol";
import {UniversalRouterLib} from "./UniversalRouterLib.sol";
import {ICurveStableSwapNg} from "../interfaces/ICurveStableSwapNg.sol";

/// @notice Mainnet FPC funder, BOLD to AZTEC via: BOLD -> USDC on Curve, then USDC -> WETH on Uniswap v3,
///         eth unwrap, and native ETH -> AZTEC
contract FPCFunderBOLD is FPCFunder {
  using SafeERC20 for IERC20;

  IUniversalRouter internal constant UNISWAP_UNIVERSAL_ROUTER =
    IUniversalRouter(0xCb640A86855f1A828c27241bA364348de28abe66);

  // Tokens
  IERC20 internal constant BOLD = IERC20(0x6440f144b7e50D6a8439336510312d2F54beB01D);
  IERC20 internal constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
  address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;

  // BOLD/USDC pool
  ICurveStableSwapNg internal constant CURVE_BOLD_USDC_POOL =
    ICurveStableSwapNg(0xEFc6516323FbD28e80B85A497B65A86243a54B3E);
  int128 internal constant CURVE_BOLD_IDX = 0;
  int128 internal constant CURVE_USDC_IDX = 1;

  // USDC/WETH pool
  uint24 internal constant USDC_WETH_POOL_FEE = 500;

  // ETH/AZTEC pool
  uint24 internal constant AZTEC_ETH_POOL_FEE = 500;
  int24 internal constant AZTEC_ETH_POOL_TICK_SPACING = 10;
  address internal constant AZTEC_ETH_POOL_HOOKS = 0xd53006d1e3110fD319a79AEEc4c527a0d265E080;

  constructor(IRegistry _registry, uint256 _rollupVersion, bytes32 _l2Beneficiary)
    FPCFunder(_registry, _rollupVersion, _l2Beneficiary)
  {
    // The Curve pool is pinned; approve once instead of per swap.
    BOLD.forceApprove(address(CURVE_BOLD_USDC_POOL), type(uint256).max);
  }

  function _token() internal view override returns (IERC20) {
    return BOLD;
  }

  function _swapToFeeAsset(uint256 _amountIn) internal override {
    // The Curve pool pays the router directly; the v3 leg then spends from the router's balance.
    uint256 usdcOut = CURVE_BOLD_USDC_POOL.exchange(
      CURVE_BOLD_IDX,
      CURVE_USDC_IDX,
      _amountIn,
      0, /* minDy */
      address(UNISWAP_UNIVERSAL_ROUTER)
    );

    bytes memory commands =
      abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN), uint8(Commands.UNWRAP_WETH), uint8(Commands.V4_SWAP));
    bytes[] memory inputs = new bytes[](3);
    // The WETH out stays in the router; the unwrap then leaves its ETH there for the v4 settle.
    inputs[0] = UniversalRouterLib.v3SwapExactInInput(
      ActionConstants.ADDRESS_THIS, usdcOut, abi.encodePacked(address(USDC), USDC_WETH_POOL_FEE, WETH)
    );
    inputs[1] = UniversalRouterLib.unwrapWethInput(ActionConstants.ADDRESS_THIS);
    inputs[2] = UniversalRouterLib.v4SwapAllInput(
      address(0), address(FEE_ASSET), AZTEC_ETH_POOL_FEE, AZTEC_ETH_POOL_TICK_SPACING, AZTEC_ETH_POOL_HOOKS
    );

    UNISWAP_UNIVERSAL_ROUTER.execute(commands, inputs, block.timestamp);
  }
}
