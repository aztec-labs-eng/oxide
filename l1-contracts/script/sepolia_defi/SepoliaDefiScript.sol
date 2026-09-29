// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {DefiNetwork} from "../DefiNetwork.sol";
import {OxideScript} from "../OxideScript.sol";
import {IDai, IFiatTokenV2_2, INonfungiblePositionManager, ITetherToken, IWETH9} from "./SepoliaDefiInterfaces.sol";

abstract contract SepoliaDefiScript is OxideScript {
  using SafeCast for int256;
  using SafeCast for uint256;

  error SepoliaDefiScript__NoEthUsdPrice(int256 answer);
  error SepoliaDefiScript__NotEnoughEth(uint256 needed, uint256 balance);

  string internal constant NETWORK = "sepolia";
  int24 internal constant USDC_WETH_RANGE_WIDTH_TICKS = 150;
  uint256 internal constant DEADLINE_DELAY = 1 hours;

  address internal broadcaster;

  function _startBroadcast() internal {
    vm.startBroadcast();
    (, broadcaster,) = vm.readCallers();
  }

  function _usdcWethSqrtPriceX96(DefiNetwork memory _n) internal view returns (uint160) {
    (uint256 usdPerEth, uint256 scale) = _ethUsdPrice(_n);
    uint256 priceX192 =
      _n.usdc < _n.weth ? Math.mulDiv(scale, 1 << 192, usdPerEth) : Math.mulDiv(usdPerEth, 1 << 192, scale);
    return Math.sqrt(priceX192).toUint160();
  }

  function _usdcForWeth(DefiNetwork memory _n, uint256 _weth) internal view returns (uint256) {
    (uint256 usdPerEth, uint256 scale) = _ethUsdPrice(_n);
    return Math.mulDiv(_weth, usdPerEth, scale);
  }

  function _mintUsdcWethPosition(DefiNetwork memory _n, int24 _tickLower, int24 _tickUpper, uint256 _weth)
    internal
    returns (uint256 tokenId)
  {
    uint256 usdc = 2 * _usdcForWeth(_n, _weth);
    _fundUsdc(_n, usdc);
    _fundWeth(_n, _weth);
    bool usdcIsToken0 = _n.usdc < _n.weth;
    (tokenId,,,) = INonfungiblePositionManager(_n.uniswapV3PositionManager)
      .mint(
        INonfungiblePositionManager.MintParams({
          token0: usdcIsToken0 ? _n.usdc : _n.weth,
          token1: usdcIsToken0 ? _n.weth : _n.usdc,
          fee: _n.uniswapV3UsdcWethPoolFee,
          tickLower: _tickLower,
          tickUpper: _tickUpper,
          amount0Desired: usdcIsToken0 ? usdc : _weth,
          amount1Desired: usdcIsToken0 ? _weth : usdc,
          amount0Min: 0,
          amount1Min: 0,
          recipient: broadcaster,
          deadline: block.timestamp + DEADLINE_DELAY
        })
      );
  }

  function _usdcWethRange(DefiNetwork memory _n, uint160 _sqrtPriceX96, int24 _tickSpacing)
    internal
    pure
    returns (int24 tickLower, int24 tickUpper)
  {
    int24 tick = _floorTick(TickMath.getTickAtSqrtPrice(_sqrtPriceX96), _tickSpacing);
    if (_n.usdc < _n.weth) {
      tickUpper = tick;
      tickLower = tick - USDC_WETH_RANGE_WIDTH_TICKS;
    } else {
      tickLower = tick + _tickSpacing;
      tickUpper = tickLower + USDC_WETH_RANGE_WIDTH_TICKS;
    }
  }

  function _floorTick(int24 _tick, int24 _tickSpacing) internal pure returns (int24) {
    int24 compressed = _tick / _tickSpacing;
    if (_tick < 0 && _tick % _tickSpacing != 0) compressed--;
    return compressed * _tickSpacing;
  }

  function _fundDai(DefiNetwork memory _n, uint256 _amount) internal {
    uint256 shortfall = _shortfall(_n.dai, _amount);
    if (shortfall > 0) IDai(_n.dai).mint(broadcaster, shortfall);
  }

  function _fundUsdc(DefiNetwork memory _n, uint256 _amount) internal {
    uint256 shortfall = _shortfall(_n.usdc, _amount);
    if (shortfall > 0) IFiatTokenV2_2(_n.usdc).mint(broadcaster, shortfall);
  }

  function _fundUsdt(DefiNetwork memory _n, uint256 _amount) internal {
    uint256 shortfall = _shortfall(_n.usdt, _amount);
    if (shortfall > 0) ITetherToken(_n.usdt).issue(shortfall);
  }

  function _fundWeth(DefiNetwork memory _n, uint256 _amount) internal {
    uint256 shortfall = _shortfall(_n.weth, _amount);
    if (shortfall == 0) return;
    require(broadcaster.balance >= shortfall, SepoliaDefiScript__NotEnoughEth(shortfall, broadcaster.balance));
    IWETH9(_n.weth).deposit{value: shortfall}();
  }

  function _ethUsdPrice(DefiNetwork memory _n) private view returns (uint256 usdPerEth, uint256 scale) {
    AggregatorV3Interface feed = AggregatorV3Interface(_n.ethUsdFeed);
    (, int256 answer,,,) = feed.latestRoundData();
    require(answer > 0, SepoliaDefiScript__NoEthUsdPrice(answer));
    usdPerEth = answer.toUint256();
    scale = 10 ** (feed.decimals() + IERC20Metadata(_n.weth).decimals() - IERC20Metadata(_n.usdc).decimals());
  }

  function _shortfall(address _token, uint256 _amount) private view returns (uint256) {
    uint256 balance = IERC20(_token).balanceOf(broadcaster);
    return balance >= _amount ? 0 : _amount - balance;
  }
}
