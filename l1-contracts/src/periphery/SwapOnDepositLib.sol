// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";
import {DAI, USDC, USDT, NATIVE_ETH, WETH, WBTC, CBBTC, LITE_PSM_USDC, UNIVERSAL_ROUTER} from "./MainnetAddresses.sol";
import {THREE_POOL, POOL3_DAI_IDX, POOL3_USDT_IDX, MAINNET_CHAIN_ID, ThreePoolLib} from "./ThreePoolLib.sol";
import {UniversalRouterLib} from "./fpc_funder/UniversalRouterLib.sol";
import {Errors} from "@periphery/Errors.sol";

library SwapOnDepositLib {
  using SafeERC20 for IERC20;

  uint24 internal constant CBBTC_WBTC_POOL_FEE = 100;
  uint256 internal constant USDC_TO_DAI_MAX_SLIPPAGE_BPS = 100;
  uint256 internal constant USDT_TO_DAI_MAX_SLIPPAGE_BPS = 100;
  uint256 internal constant CBBTC_TO_WBTC_MAX_SLIPPAGE_BPS = 50;

  function settle(address _token) internal returns (address settledToken) {
    if (block.chainid != MAINNET_CHAIN_ID) {
      settledToken = _token;
    } else if (_token == address(USDC)) {
      settledToken = _usdcToDai();
    } else if (_token == address(USDT)) {
      settledToken = _usdtToDai();
    } else if (_token == NATIVE_ETH) {
      settledToken = _ethToWeth();
    } else if (_token == address(CBBTC)) {
      settledToken = _cbBtcToWbtc();
    } else {
      settledToken = _token;
    }
  }

  function _minAmountOut(uint256 _parOut, uint256 _maxSlippageBps) private pure returns (uint256 minAmountOut) {
    minAmountOut = (_parOut * (ThreePoolLib.BPS_DENOMINATOR - _maxSlippageBps)) / ThreePoolLib.BPS_DENOMINATOR;
  }

  function _balance(IERC20 _token) private view returns (uint256 amount) {
    amount = _token.balanceOf(address(this));
    require(amount > 0, Errors.SIPA__EmptyBalance());
  }

  function _usdcToDai() private returns (address settledToken) {
    uint256 amountIn = _balance(USDC);
    uint256 minAmountOut =
      _minAmountOut(amountIn * ThreePoolLib.STABLE_TO_DAI_DECIMAL_SCALE, USDC_TO_DAI_MAX_SLIPPAGE_BPS);
    USDC.forceApprove(address(LITE_PSM_USDC), amountIn);
    uint256 amountOut = LITE_PSM_USDC.sellGem(address(this), amountIn);
    require(amountOut >= minAmountOut, Errors.SwapOnDepositLib__InsufficientOutput(amountOut, minAmountOut));
    settledToken = address(DAI);
  }

  function _usdtToDai() private returns (address settledToken) {
    uint256 amountIn = _balance(USDT);
    uint256 minAmountOut =
      _minAmountOut(amountIn * ThreePoolLib.STABLE_TO_DAI_DECIMAL_SCALE, USDT_TO_DAI_MAX_SLIPPAGE_BPS);
    USDT.forceApprove(address(THREE_POOL), amountIn);
    THREE_POOL.exchange(POOL3_USDT_IDX, POOL3_DAI_IDX, amountIn, minAmountOut);
    settledToken = address(DAI);
  }

  function _ethToWeth() private returns (address settledToken) {
    uint256 amountIn = address(this).balance;
    require(amountIn > 0, Errors.SIPA__EmptyBalance());
    WETH.deposit{value: amountIn}();
    settledToken = address(WETH);
  }

  function _cbBtcToWbtc() private returns (address settledToken) {
    uint256 amountIn = _balance(CBBTC);
    uint256 minAmountOut = _minAmountOut(amountIn, CBBTC_TO_WBTC_MAX_SLIPPAGE_BPS);
    CBBTC.safeTransfer(address(UNIVERSAL_ROUTER), amountIn);
    bytes[] memory inputs = new bytes[](1);
    inputs[0] = UniversalRouterLib.v3SwapExactInInput(
      address(this), amountIn, minAmountOut, abi.encodePacked(CBBTC, CBBTC_WBTC_POOL_FEE, WBTC)
    );
    UNIVERSAL_ROUTER.execute(abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN)), inputs, block.timestamp);
    settledToken = address(WBTC);
  }
}
