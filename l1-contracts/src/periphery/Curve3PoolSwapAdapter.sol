// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {IDepositSwapAdapter} from "./interfaces/IDepositSwapAdapter.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Ownerless adapter for one immutable Curve 3pool token route.
contract Curve3PoolSwapAdapter is IDepositSwapAdapter, ReentrancyGuardTransient {
  using SafeERC20 for IERC20;

  IERC20 public immutable INPUT_TOKEN;
  IERC20 public immutable OUTPUT_TOKEN;
  ICurve3Pool public immutable POOL;
  int128 public immutable INPUT_INDEX;
  int128 public immutable OUTPUT_INDEX;

  constructor(IERC20 _inputToken, IERC20 _outputToken, ICurve3Pool _pool, int128 _inputIndex, int128 _outputIndex) {
    require(
      address(_inputToken) != address(0) && address(_outputToken) != address(0),
      Errors.Curve3PoolSwapAdapter__InvalidToken()
    );
    require(address(_pool).code.length > 0, Errors.Curve3PoolSwapAdapter__InvalidPool());
    require(
      _inputIndex >= 0 && _outputIndex >= 0 && _inputIndex != _outputIndex, Errors.Curve3PoolSwapAdapter__InvalidIndex()
    );
    require(
      _pool.coins(uint256(uint128(_inputIndex))) == address(_inputToken)
        && _pool.coins(uint256(uint128(_outputIndex))) == address(_outputToken),
      Errors.Curve3PoolSwapAdapter__CoinMismatch()
    );

    INPUT_TOKEN = _inputToken;
    OUTPUT_TOKEN = _outputToken;
    POOL = _pool;
    INPUT_INDEX = _inputIndex;
    OUTPUT_INDEX = _outputIndex;
  }

  /// @inheritdoc IDepositSwapAdapter
  function swap(uint256 _amountIn) external nonReentrant returns (uint256 amountOut) {
    uint256 outputBefore = OUTPUT_TOKEN.balanceOf(address(this));
    INPUT_TOKEN.safeTransferFrom(msg.sender, address(this), _amountIn);
    INPUT_TOKEN.forceApprove(address(POOL), _amountIn);
    POOL.exchange(INPUT_INDEX, OUTPUT_INDEX, _amountIn, 0);
    INPUT_TOKEN.forceApprove(address(POOL), 0);
    amountOut = OUTPUT_TOKEN.balanceOf(address(this)) - outputBefore;
    OUTPUT_TOKEN.safeTransfer(msg.sender, amountOut);
  }
}
