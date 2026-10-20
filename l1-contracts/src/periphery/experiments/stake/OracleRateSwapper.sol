// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IStakePriceOracle} from "@periphery/experiments/stake/interfaces/IStakePriceOracle.sol";
import {IStakeSwapper} from "@periphery/experiments/stake/interfaces/IStakeSwapper.sol";
import {StakeErrors} from "@periphery/experiments/stake/StakeErrors.sol";

contract OracleRateSwapper is IStakeSwapper, Ownable {
  using SafeERC20 for IERC20;

  uint256 internal constant MAINNET_CHAIN_ID = 1;
  uint256 internal constant ONE = 1e18;

  IERC20 public immutable TOKEN_IN;
  IERC20 public immutable TOKEN_OUT;
  IStakePriceOracle public immutable ORACLE;
  bool public immutable SELLS_ASSET;

  constructor(IERC20 _tokenIn, IERC20 _tokenOut, IStakePriceOracle _oracle, bool _sellsAsset, address _owner)
    Ownable(_owner)
  {
    require(block.chainid != MAINNET_CHAIN_ID, StakeErrors.OracleRateSwapper__TestnetOnly());
    TOKEN_IN = _tokenIn;
    TOKEN_OUT = _tokenOut;
    ORACLE = _oracle;
    SELLS_ASSET = _sellsAsset;
  }

  function withdraw(IERC20 _token, address _to, uint256 _amount) external onlyOwner {
    _token.safeTransfer(_to, _amount);
  }

  function quote(uint256 _amountIn) public view returns (uint256) {
    if (SELLS_ASSET) {
      return ORACLE.assetToDai(_amountIn);
    }
    return (_amountIn * ONE) / ORACLE.assetToDai(ONE);
  }

  function swap(uint256 _amountIn, uint256 _minAmountOut, address _recipient) external returns (uint256 amountOut) {
    amountOut = quote(_amountIn);
    require(amountOut >= _minAmountOut, StakeErrors.OracleRateSwapper__InsufficientOutput(amountOut, _minAmountOut));
    TOKEN_OUT.safeTransfer(_recipient, amountOut);
  }
}
