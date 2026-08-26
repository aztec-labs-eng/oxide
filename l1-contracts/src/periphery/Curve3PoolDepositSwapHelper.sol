// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Errors} from "./Errors.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {IDepositSwapHelper} from "./interfaces/IDepositSwapHelper.sol";

IERC20 constant DAI = IERC20(0x6B175474E89094C44Da98b954EedeAC495271d0F);
IERC20 constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
IERC20 constant USDT = IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7);

contract Curve3PoolDepositSwapHelper is IDepositSwapHelper {
  using SafeERC20 for IERC20;

  ICurve3Pool public constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);

  int128 internal constant DAI_INDEX = 0;
  int128 internal constant USDC_INDEX = 1;
  int128 internal constant USDT_INDEX = 2;
  uint256 internal constant MAINNET_CHAIN_ID = 1;

  constructor() {
    USDC.forceApprove(address(THREE_POOL), type(uint256).max);
    USDT.forceApprove(address(THREE_POOL), type(uint256).max);
  }

  function outputToken() external pure override returns (IERC20) {
    return DAI;
  }

  function swap(IERC20 inputToken, uint256 amountIn, address recipient) external override {
    require(
      block.chainid == MAINNET_CHAIN_ID && (inputToken == USDC || inputToken == USDT),
      Errors.Curve3PoolDepositSwapHelper__InvalidInput(address(inputToken))
    );
    inputToken.safeTransferFrom(msg.sender, address(this), amountIn);
    int128 inputIndex = inputToken == USDC ? USDC_INDEX : USDT_INDEX;
    uint256 balanceBefore = DAI.balanceOf(address(this));
    THREE_POOL.exchange(inputIndex, DAI_INDEX, amountIn, 0);
    DAI.safeTransfer(recipient, DAI.balanceOf(address(this)) - balanceBefore);
  }
}
