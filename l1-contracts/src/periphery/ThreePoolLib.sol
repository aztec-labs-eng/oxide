// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {Errors} from "@periphery/Errors.sol";

int128 constant POOL3_DAI_IDX = 0;
int128 constant POOL3_USDC_IDX = 1;
int128 constant POOL3_USDT_IDX = 2;

library ThreePoolLib {
  using SafeERC20 for IERC20;

  uint256 internal constant BPS_DENOMINATOR = 10_000;
  uint256 internal constant SWAP_MAX_SLIPPAGE_BPS = 100;
  uint256 internal constant STABLE_TO_DAI_DECIMAL_SCALE = 1e12;

  function coin(ICurve3Pool _threePool, int128 _index) internal view returns (address) {
    return _threePool.coins(uint256(uint128(_index)));
  }

  function swapInputs(ICurve3Pool _threePool, address _dai) internal view returns (address usdc, address usdt) {
    if (address(_threePool) == address(0)) {
      return (address(0), address(0));
    }
    address poolDai = coin(_threePool, POOL3_DAI_IDX);
    require(poolDai == _dai, Errors.ThreePool__DaiMismatch(address(_threePool), poolDai, _dai));
    return (coin(_threePool, POOL3_USDC_IDX), coin(_threePool, POOL3_USDT_IDX));
  }

  function swapToDai(ICurve3Pool _threePool, address _dai, address _usdc, address _usdt, address _token)
    internal
    returns (address settledToken)
  {
    if (_token != _usdc && _token != _usdt) {
      return _token;
    }

    uint256 sent = IERC20(_token).balanceOf(address(this));
    require(sent > 0, Errors.SIPA__EmptyBalance());

    int128 idxIn = _token == _usdc ? POOL3_USDC_IDX : POOL3_USDT_IDX;
    uint256 minDy = (sent * STABLE_TO_DAI_DECIMAL_SCALE * (BPS_DENOMINATOR - SWAP_MAX_SLIPPAGE_BPS)) / BPS_DENOMINATOR;
    IERC20(_token).forceApprove(address(_threePool), sent);
    _threePool.exchange(idxIn, POOL3_DAI_IDX, sent, minDy);
    return _dai;
  }

  function swapDaiTo(
    ICurve3Pool _pool,
    address _dai,
    int128 _idxOut,
    address _tokenOut,
    uint256 _amountIn,
    uint256 _maxSlippageBps
  ) internal returns (uint256 tokenOutBalance) {
    uint256 minDy = (_amountIn * (BPS_DENOMINATOR - _maxSlippageBps)) / BPS_DENOMINATOR / STABLE_TO_DAI_DECIMAL_SCALE;
    IERC20(_dai).forceApprove(address(_pool), _amountIn);
    _pool.exchange(POOL3_DAI_IDX, _idxOut, _amountIn, minDy);
    return IERC20(_tokenOut).balanceOf(address(this));
  }
}
