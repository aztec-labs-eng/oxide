// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IStakeSwapper} from "@periphery/experiments/stake/interfaces/IStakeSwapper.sol";
import {StakeErrors} from "@periphery/experiments/stake/StakeErrors.sol";

contract FixedRateSwapper is IStakeSwapper, Ownable {
  using SafeERC20 for IERC20;

  uint256 public constant RATE_PRECISION = 1e18;
  uint256 internal constant MAINNET_CHAIN_ID = 1;

  IERC20 public immutable TOKEN_IN;
  IERC20 public immutable TOKEN_OUT;

  uint256 public rate;

  event RateSet(uint256 rate);

  constructor(IERC20 _tokenIn, IERC20 _tokenOut, uint256 _rate, address _owner) Ownable(_owner) {
    require(block.chainid != MAINNET_CHAIN_ID, StakeErrors.FixedRateSwapper__TestnetOnly());
    TOKEN_IN = _tokenIn;
    TOKEN_OUT = _tokenOut;
    rate = _rate;
    emit RateSet(_rate);
  }

  function setRate(uint256 _rate) external onlyOwner {
    rate = _rate;
    emit RateSet(_rate);
  }

  function withdraw(IERC20 _token, address _to, uint256 _amount) external onlyOwner {
    _token.safeTransfer(_to, _amount);
  }

  function quote(uint256 _amountIn) public view returns (uint256) {
    return (_amountIn * rate) / RATE_PRECISION;
  }

  function swap(uint256 _amountIn, uint256 _minAmountOut, address _recipient) external returns (uint256 amountOut) {
    amountOut = quote(_amountIn);
    require(amountOut >= _minAmountOut, StakeErrors.FixedRateSwapper__InsufficientOutput(amountOut, _minAmountOut));
    TOKEN_OUT.safeTransfer(_recipient, amountOut);
  }
}
