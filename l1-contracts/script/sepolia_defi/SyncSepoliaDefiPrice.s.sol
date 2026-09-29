// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {console} from "forge-std/console.sol";

import {DefiNetwork, DefiNetworkFile} from "../DefiNetwork.sol";
import {INonfungiblePositionManager, ISwapRouter02, IUniswapV3Pool} from "./SepoliaDefiInterfaces.sol";
import {SepoliaDefiScript} from "./SepoliaDefiScript.sol";

contract SyncSepoliaDefiPrice is SepoliaDefiScript {
  using SafeERC20 for IERC20;

  error SyncSepoliaDefiPrice__NoRangePosition(address owner);

  uint256 internal constant MAX_PRICE_DEVIATION_BPS = 20;

  function run() external {
    DefiNetwork memory n = DefiNetworkFile.read(NETWORK);
    IUniswapV3Pool pool = IUniswapV3Pool(n.uniswapV3UsdcWethPool);
    uint160 target = _usdcWethSqrtPriceX96(n);

    _startBroadcast();
    (uint160 current,,,,,,) = pool.slot0();
    uint256 deviationBps = _priceDeviationBps(current, target);
    console.log("USDC/WETH pool deviation from the ETH/USD feed (bps)", deviationBps);
    if (deviationBps > MAX_PRICE_DEVIATION_BPS) {
      _swapTowards(n, pool, current, target);
    }
    _moveRangeToFeedPriceIfNeeded(n, pool, target);
    vm.stopBroadcast();
  }

  function _swapTowards(DefiNetwork memory _n, IUniswapV3Pool _pool, uint160 _current, uint160 _target) internal {
    bool zeroForOne = _target < _current;
    uint128 liquidity = _pool.liquidity();
    uint256 amountIn = zeroForOne
      ? SqrtPriceMath.getAmount0Delta(_target, _current, liquidity, true)
      : SqrtPriceMath.getAmount1Delta(_current, _target, liquidity, true);
    amountIn += amountIn / 10 + 1;

    address tokenIn = zeroForOne ? _pool.token0() : _pool.token1();
    if (tokenIn == _n.usdc) _fundUsdc(_n, amountIn);
    else _fundWeth(_n, amountIn);
    if (IERC20(tokenIn).allowance(broadcaster, _n.uniswapV3SwapRouter02) < amountIn) {
      IERC20(tokenIn).forceApprove(_n.uniswapV3SwapRouter02, type(uint256).max);
    }

    ISwapRouter02(_n.uniswapV3SwapRouter02)
      .exactInputSingle(
        ISwapRouter02.ExactInputSingleParams({
          tokenIn: tokenIn,
          tokenOut: zeroForOne ? _pool.token1() : _pool.token0(),
          fee: _pool.fee(),
          recipient: broadcaster,
          amountIn: amountIn,
          amountOutMinimum: 0,
          sqrtPriceLimitX96: _target
        })
      );
  }

  function _moveRangeToFeedPriceIfNeeded(DefiNetwork memory _n, IUniswapV3Pool _pool, uint160 _target) internal {
    (uint256 tokenId, int24 tickLower, int24 tickUpper, uint128 liquidity) = _rangePosition(_n, _pool);
    (int24 targetTickLower, int24 targetTickUpper) = _usdcWethRange(_n, _target, _pool.tickSpacing());
    if (tickLower == targetTickLower && tickUpper == targetTickUpper) return;

    (uint160 current,,,,,,) = _pool.slot0();
    if (_priceDeviationBps(current, _target) > MAX_PRICE_DEVIATION_BPS) {
      console.log("The pool price did not reach the feed price. Run the sync again to move the WETH range.");
      return;
    }
    _withdrawPosition(_n, tokenId, liquidity);
    tokenId = _mintUsdcWethPosition(_n, targetTickLower, targetTickUpper, IERC20(_n.weth).balanceOf(broadcaster));
    console.log("Moved the WETH range to the feed price in position", tokenId);
  }

  function _withdrawPosition(DefiNetwork memory _n, uint256 _tokenId, uint128 _liquidity) internal {
    INonfungiblePositionManager positionManager = INonfungiblePositionManager(_n.uniswapV3PositionManager);
    positionManager.decreaseLiquidity(
      INonfungiblePositionManager.DecreaseLiquidityParams({
        tokenId: _tokenId,
        liquidity: _liquidity,
        amount0Min: 0,
        amount1Min: 0,
        deadline: block.timestamp + DEADLINE_DELAY
      })
    );
    positionManager.collect(
      INonfungiblePositionManager.CollectParams({
        tokenId: _tokenId, recipient: broadcaster, amount0Max: type(uint128).max, amount1Max: type(uint128).max
      })
    );
  }

  function _rangePosition(DefiNetwork memory _n, IUniswapV3Pool _pool)
    internal
    view
    returns (uint256 tokenId, int24 tickLower, int24 tickUpper, uint128 liquidity)
  {
    INonfungiblePositionManager positionManager = INonfungiblePositionManager(_n.uniswapV3PositionManager);
    int24 fullRangeTickLower = TickMath.minUsableTick(_pool.tickSpacing());
    uint256 count = positionManager.balanceOf(broadcaster);
    for (uint256 i; i < count; ++i) {
      tokenId = positionManager.tokenOfOwnerByIndex(broadcaster, i);
      (tickLower, tickUpper, liquidity) = _poolPosition(positionManager, tokenId, _pool);
      if (liquidity > 0 && tickLower != fullRangeTickLower) return (tokenId, tickLower, tickUpper, liquidity);
    }
    revert SyncSepoliaDefiPrice__NoRangePosition(broadcaster);
  }

  function _poolPosition(INonfungiblePositionManager _positionManager, uint256 _tokenId, IUniswapV3Pool _pool)
    internal
    view
    returns (int24 tickLower, int24 tickUpper, uint128 liquidity)
  {
    address token0;
    address token1;
    uint24 fee;
    (,, token0, token1, fee, tickLower, tickUpper, liquidity,,,,) = _positionManager.positions(_tokenId);
    if (token0 != _pool.token0() || token1 != _pool.token1() || fee != _pool.fee()) return (0, 0, 0);
  }

  function _priceDeviationBps(uint160 _a, uint160 _b) internal pure returns (uint256) {
    (uint256 high, uint256 low) = _a > _b ? (uint256(_a), uint256(_b)) : (uint256(_b), uint256(_a));
    uint256 sqrtRatio = Math.mulDiv(high, 1e9, low);
    return sqrtRatio * sqrtRatio / 1e14 - 1e4;
  }
}
