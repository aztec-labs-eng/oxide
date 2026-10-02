// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {IImmutableState} from "@uniswap/v4-periphery/src/interfaces/IImmutableState.sol";
import {IUniswapV2Pair} from "@uniswap/v2-core/contracts/interfaces/IUniswapV2Pair.sol";
import {Vm} from "forge-std/Vm.sol";

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";

struct EthFeeAssetPool {
  address feeAsset;
  uint24 fee;
  int24 tickSpacing;
  address hooks;
}

struct DefiNetwork {
  address dai;
  address usdc;
  address usdt;
  address weth;
  address curveThreePool;
  address curveThreePoolToken;
  address ethUsdFeed;
  address uniswapUniversalRouter;
  address uniswapPermit2;
  address uniswapV2DaiWethPair;
  address uniswapV3Factory;
  address uniswapV3PositionManager;
  address uniswapV3SwapRouter02;
  address uniswapV3UsdcWethPool;
  uint24 uniswapV3UsdcWethPoolFee;
  address uniswapV4PoolManager;
  address uniswapV4PositionManager;
  address uniswapV4StateView;
  EthFeeAssetPool uniswapV4EthFeeAssetPool;
}

interface IUniswapV3PoolImmutables {
  function factory() external view returns (address);
  function token0() external view returns (address);
  function token1() external view returns (address);
  function fee() external view returns (uint24);
}

library DefiNetworkFile {
  using SafeCast for uint256;
  using SafeCast for int256;
  using StateLibrary for IPoolManager;

  error DefiNetworkFile__ChainMismatch(string check);

  Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

  function path(string memory _network) internal pure returns (string memory) {
    return string.concat("defi/", _network, ".json");
  }

  function read(string memory _network) internal view returns (DefiNetwork memory n) {
    string memory json = VM.readFile(path(_network));
    n.dai = VM.parseJsonAddress(json, ".tokens.dai");
    n.usdc = VM.parseJsonAddress(json, ".tokens.usdc");
    n.usdt = VM.parseJsonAddress(json, ".tokens.usdt");
    n.weth = VM.parseJsonAddress(json, ".tokens.weth");
    n.curveThreePool = VM.parseJsonAddress(json, ".curve.threePool");
    n.curveThreePoolToken = VM.parseJsonAddress(json, ".curve.threePoolToken");
    n.ethUsdFeed = VM.parseJsonAddress(json, ".ethUsdFeed");
    n.uniswapUniversalRouter = VM.parseJsonAddress(json, ".uniswap.universalRouter");
    n.uniswapPermit2 = VM.parseJsonAddress(json, ".uniswap.permit2");
    n.uniswapV2DaiWethPair = VM.parseJsonAddress(json, ".uniswap.v2.daiWethPair");
    n.uniswapV3Factory = VM.parseJsonAddress(json, ".uniswap.v3.factory");
    n.uniswapV3PositionManager = VM.parseJsonAddress(json, ".uniswap.v3.positionManager");
    n.uniswapV3SwapRouter02 = VM.parseJsonAddress(json, ".uniswap.v3.swapRouter02");
    n.uniswapV3UsdcWethPool = VM.parseJsonAddress(json, ".uniswap.v3.usdcWethPool");
    n.uniswapV3UsdcWethPoolFee = VM.parseJsonUint(json, ".uniswap.v3.usdcWethPoolFee").toUint24();
    n.uniswapV4PoolManager = VM.parseJsonAddress(json, ".uniswap.v4.poolManager");
    n.uniswapV4PositionManager = VM.parseJsonAddress(json, ".uniswap.v4.positionManager");
    n.uniswapV4StateView = VM.parseJsonAddress(json, ".uniswap.v4.stateView");
    n.uniswapV4EthFeeAssetPool = EthFeeAssetPool({
      feeAsset: VM.parseJsonAddress(json, ".uniswap.v4.ethFeeAssetPool.feeAsset"),
      fee: VM.parseJsonUint(json, ".uniswap.v4.ethFeeAssetPool.fee").toUint24(),
      tickSpacing: VM.parseJsonInt(json, ".uniswap.v4.ethFeeAssetPool.tickSpacing").toInt24(),
      hooks: VM.parseJsonAddress(json, ".uniswap.v4.ethFeeAssetPool.hooks")
    });
  }

  function write(DefiNetwork memory _n, string memory _network) internal {
    string memory root = "defiNetwork";
    VM.serializeString(root, "tokens", _tokensJson(_n));
    VM.serializeString(root, "curve", _curveJson(_n));
    VM.serializeAddress(root, "ethUsdFeed", _n.ethUsdFeed);
    VM.writeJson(VM.serializeString(root, "uniswap", _uniswapJson(_n)), path(_network));
    VM.writeLine(path(_network), "");
  }

  function ethFeeAssetPoolKey(DefiNetwork memory _n) internal pure returns (PoolKey memory) {
    EthFeeAssetPool memory pool = _n.uniswapV4EthFeeAssetPool;
    return PoolKey({
      currency0: Currency.wrap(address(0)),
      currency1: Currency.wrap(pool.feeAsset),
      fee: pool.fee,
      tickSpacing: pool.tickSpacing,
      hooks: IHooks(pool.hooks)
    });
  }

  function requireMatchesChain(DefiNetwork memory _n) internal view {
    ICurve3Pool threePool = ICurve3Pool(_n.curveThreePool);
    _require(threePool.coins(0) == _n.dai, "curve.threePool coins(0) is not tokens.dai");
    _require(threePool.coins(1) == _n.usdc, "curve.threePool coins(1) is not tokens.usdc");
    _require(threePool.coins(2) == _n.usdt, "curve.threePool coins(2) is not tokens.usdt");

    IUniswapV2Pair v2Pair = IUniswapV2Pair(_n.uniswapV2DaiWethPair);
    (address v2Coin0, address v2Coin1) = _n.dai < _n.weth ? (_n.dai, _n.weth) : (_n.weth, _n.dai);
    _require(v2Pair.token0() == v2Coin0 && v2Pair.token1() == v2Coin1, "uniswap.v2.daiWethPair is not DAI/WETH");

    IUniswapV3PoolImmutables v3Pool = IUniswapV3PoolImmutables(_n.uniswapV3UsdcWethPool);
    (address token0, address token1) = _n.usdc < _n.weth ? (_n.usdc, _n.weth) : (_n.weth, _n.usdc);
    _require(v3Pool.factory() == _n.uniswapV3Factory, "uniswap.v3.usdcWethPool is not from uniswap.v3.factory");
    _require(v3Pool.token0() == token0 && v3Pool.token1() == token1, "uniswap.v3.usdcWethPool is not USDC/WETH");
    _require(v3Pool.fee() == _n.uniswapV3UsdcWethPoolFee, "uniswap.v3.usdcWethPoolFee");

    _require(
      address(IImmutableState(_n.uniswapUniversalRouter).poolManager()) == _n.uniswapV4PoolManager,
      "uniswap.universalRouter does not route through uniswap.v4.poolManager"
    );
    (uint160 sqrtPriceX96,,,) =
      IPoolManager(_n.uniswapV4PoolManager).getSlot0(PoolIdLibrary.toId(ethFeeAssetPoolKey(_n)));
    _require(sqrtPriceX96 != 0, "uniswap.v4.ethFeeAssetPool is not initialized");

    (, int256 answer,,,) = AggregatorV3Interface(_n.ethUsdFeed).latestRoundData();
    _require(answer > 0, "ethUsdFeed has no price");
  }

  function _tokensJson(DefiNetwork memory _n) private returns (string memory) {
    string memory obj = "defiNetwork.tokens";
    VM.serializeAddress(obj, "dai", _n.dai);
    VM.serializeAddress(obj, "usdc", _n.usdc);
    VM.serializeAddress(obj, "usdt", _n.usdt);
    return VM.serializeAddress(obj, "weth", _n.weth);
  }

  function _curveJson(DefiNetwork memory _n) private returns (string memory) {
    string memory obj = "defiNetwork.curve";
    VM.serializeAddress(obj, "threePool", _n.curveThreePool);
    return VM.serializeAddress(obj, "threePoolToken", _n.curveThreePoolToken);
  }

  function _uniswapJson(DefiNetwork memory _n) private returns (string memory) {
    string memory v2 = "defiNetwork.uniswap.v2";
    v2 = VM.serializeAddress(v2, "daiWethPair", _n.uniswapV2DaiWethPair);

    string memory v3 = "defiNetwork.uniswap.v3";
    VM.serializeAddress(v3, "factory", _n.uniswapV3Factory);
    VM.serializeAddress(v3, "positionManager", _n.uniswapV3PositionManager);
    VM.serializeAddress(v3, "swapRouter02", _n.uniswapV3SwapRouter02);
    VM.serializeAddress(v3, "usdcWethPool", _n.uniswapV3UsdcWethPool);
    v3 = VM.serializeUint(v3, "usdcWethPoolFee", _n.uniswapV3UsdcWethPoolFee);

    string memory pool = "defiNetwork.uniswap.v4.ethFeeAssetPool";
    VM.serializeAddress(pool, "feeAsset", _n.uniswapV4EthFeeAssetPool.feeAsset);
    VM.serializeUint(pool, "fee", _n.uniswapV4EthFeeAssetPool.fee);
    VM.serializeInt(pool, "tickSpacing", _n.uniswapV4EthFeeAssetPool.tickSpacing);
    pool = VM.serializeAddress(pool, "hooks", _n.uniswapV4EthFeeAssetPool.hooks);

    string memory v4 = "defiNetwork.uniswap.v4";
    VM.serializeAddress(v4, "poolManager", _n.uniswapV4PoolManager);
    VM.serializeAddress(v4, "positionManager", _n.uniswapV4PositionManager);
    VM.serializeAddress(v4, "stateView", _n.uniswapV4StateView);
    v4 = VM.serializeString(v4, "ethFeeAssetPool", pool);

    string memory uniswap = "defiNetwork.uniswap";
    VM.serializeAddress(uniswap, "universalRouter", _n.uniswapUniversalRouter);
    VM.serializeAddress(uniswap, "permit2", _n.uniswapPermit2);
    VM.serializeString(uniswap, "v2", v2);
    VM.serializeString(uniswap, "v3", v3);
    return VM.serializeString(uniswap, "v4", v4);
  }

  function _require(bool _ok, string memory _check) private pure {
    require(_ok, DefiNetworkFile__ChainMismatch(_check));
  }
}
