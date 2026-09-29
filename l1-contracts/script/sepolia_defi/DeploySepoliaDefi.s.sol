// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {FeeAssetHandler} from "@aztec/mock/FeeAssetHandler.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {IMulticall3} from "forge-std/interfaces/IMulticall3.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {console} from "forge-std/console.sol";

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {FixedPriceAggregator} from "@test/mocks/FixedPriceAggregator.sol";

import {DefiNetwork, DefiNetworkFile, EthFeeAssetPool} from "../DefiNetwork.sol";
import {
  ICurveStableSwap3Pool,
  ICurveToken,
  IFiatTokenProxy,
  IFiatTokenV2_2,
  INonfungiblePositionManager,
  IPermit2Approve,
  IUniswapV3Pool,
  IV4PositionManager
} from "./SepoliaDefiInterfaces.sol";
import {SepoliaDefiScript} from "./SepoliaDefiScript.sol";

contract DeploySepoliaDefi is SepoliaDefiScript {
  using SafeCast for int256;
  using SafeCast for uint256;
  using SafeERC20 for IERC20;
  using StateLibrary for IPoolManager;

  error DeploySepoliaDefi__DeployFailed(string name);
  error DeploySepoliaDefi__RuntimeCodeMismatch(string name, bytes32 codeHash);
  error DeploySepoliaDefi__FeeAssetHandlerMismatch(address handlerFeeAsset, address rollupFeeAsset);

  address internal constant WETH = 0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14;
  address internal constant CHAINLINK_ETH_USD_FEED = 0x694AA1769357215DE4FAC081bf1f309aDC325306;
  address internal constant UNIVERSAL_ROUTER = 0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b;
  address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
  address internal constant V3_FACTORY = 0x0227628f3F023bb0B980b67D528571c95c6DaC1c;
  address internal constant V3_POSITION_MANAGER = 0x1238536071E1c677A632429e3655c799b22cDA52;
  address internal constant V3_SWAP_ROUTER_02 = 0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E;
  address internal constant V4_POOL_MANAGER = 0xE03A1074c86CFeDd5C142C4F04F1a1536e203543;
  address internal constant V4_POSITION_MANAGER = 0x429ba70129df741B2Ca2a85BC3A2a3328e5c09b4;
  address internal constant V4_STATE_VIEW = 0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C;
  address internal constant MULTICALL3 = 0xcA11bde05977b3631167028862bE2a173976CA11;
  address internal constant USDC_PROXY_ADMIN = 0x000000000000000000000000000000000000dEaD;

  uint256 internal constant CURVE_A = 4000;
  uint256 internal constant CURVE_FEE = 1_500_000;
  uint256 internal constant CURVE_ADMIN_FEE = 10_000_000_000;
  uint256 internal constant CURVE_SEED_PER_COIN = 10_000_000;
  uint256 internal constant TEST_FUNDS_PER_STABLECOIN = 1_000_000;

  uint24 internal constant USDC_WETH_POOL_FEE = 500;
  uint256 internal constant USDC_WETH_FULL_RANGE_WETH = 0.02 ether;

  uint24 internal constant ETH_FEE_ASSET_POOL_FEE = 3000;
  int24 internal constant ETH_FEE_ASSET_POOL_TICK_SPACING = 60;
  int24 internal constant ETH_FEE_ASSET_BAND_WIDTH_TICKS = 6960;
  uint256 internal constant FEE_ASSET_HANDLER_MINTS = 500;

  function run() external returns (DefiNetwork memory n) {
    FeeAssetHandler handler = FeeAssetHandler(_envAddress("OXIDE_FEE_ASSET_HANDLER"));
    uint256 usdcWethRangeWeth = _envOr("OXIDE_SEPOLIA_USDC_WETH_RANGE_WETH", uint256(1 ether));
    uint256 feeAssetPerEth = _envOr("OXIDE_SEPOLIA_FEE_ASSET_PER_ETH", uint256(145_000));
    n = _sepoliaContracts(_rollupFeeAsset(handler));

    _startBroadcast();
    _deployStablecoins(n);
    _deployCurveThreePool(n);
    n.ethUsdFeed = _deployFixedEthUsdFeed();
    _deployUsdcWethPool(n, usdcWethRangeWeth);
    _deployEthFeeAssetPool(n, handler, feeAssetPerEth);
    vm.stopBroadcast();

    _writeNetworkFile(n);
  }

  function deployFixedEthUsdFeed() external returns (DefiNetwork memory n) {
    n = DefiNetworkFile.read(NETWORK);
    _startBroadcast();
    n.ethUsdFeed = _deployFixedEthUsdFeed();
    vm.stopBroadcast();

    _writeNetworkFile(n);
  }

  function _writeNetworkFile(DefiNetwork memory _n) internal {
    DefiNetworkFile.requireMatchesChain(_n);
    if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
      DefiNetworkFile.write(_n, NETWORK);
      console.log("Wrote", DefiNetworkFile.path(NETWORK));
    }
  }

  function _deployFixedEthUsdFeed() internal returns (address feed) {
    AggregatorV3Interface chainlink = AggregatorV3Interface(CHAINLINK_ETH_USD_FEED);
    (, int256 chainlinkAnswer,,,) = chainlink.latestRoundData();
    int256 answer = _envOr("OXIDE_SEPOLIA_ETH_USD_ANSWER", chainlinkAnswer.toUint256()).toInt256();
    feed = address(new FixedPriceAggregator(chainlink.decimals(), answer));
    console.log("FixedPriceAggregator", feed);
    console.log("  ETH/USD answer", answer.toUint256(), "decimals", uint256(chainlink.decimals()));
  }

  function _rollupFeeAsset(FeeAssetHandler _handler) internal view returns (address feeAsset) {
    IRegistry registry = IRegistry(_envAddress("OXIDE_REGISTRY"));
    IRollup rollup = IRollup(address(registry.getRollup(_envUint("OXIDE_ROLLUP_VERSION"))));
    feeAsset = address(rollup.getFeeAsset());
    address handlerFeeAsset = address(_handler.FEE_ASSET());
    require(handlerFeeAsset == feeAsset, DeploySepoliaDefi__FeeAssetHandlerMismatch(handlerFeeAsset, feeAsset));
  }

  function _sepoliaContracts(address _feeAsset) internal pure returns (DefiNetwork memory n) {
    n.weth = WETH;
    n.uniswapUniversalRouter = UNIVERSAL_ROUTER;
    n.uniswapPermit2 = PERMIT2;
    n.uniswapV3Factory = V3_FACTORY;
    n.uniswapV3PositionManager = V3_POSITION_MANAGER;
    n.uniswapV3SwapRouter02 = V3_SWAP_ROUTER_02;
    n.uniswapV3UsdcWethPoolFee = USDC_WETH_POOL_FEE;
    n.uniswapV4PoolManager = V4_POOL_MANAGER;
    n.uniswapV4PositionManager = V4_POSITION_MANAGER;
    n.uniswapV4StateView = V4_STATE_VIEW;
    n.uniswapV4EthFeeAssetPool = EthFeeAssetPool({
      feeAsset: _feeAsset, fee: ETH_FEE_ASSET_POOL_FEE, tickSpacing: ETH_FEE_ASSET_POOL_TICK_SPACING, hooks: address(0)
    });
  }

  function _deployStablecoins(DefiNetwork memory _n) internal {
    _n.dai = _deployMainnetCopy("dai", abi.encode(block.chainid));
    _n.usdt = _deployMainnetCopy("usdt", abi.encode(uint256(0), string("Tether USD"), string("USDT"), uint256(6)));

    address usdcImplementation = _deployMainnetCopy("usdc_implementation", "");
    _n.usdc = _deployMainnetCopy("usdc_proxy", abi.encode(usdcImplementation));
    IFiatTokenProxy(_n.usdc).changeAdmin(USDC_PROXY_ADMIN);
    IFiatTokenV2_2 usdc = IFiatTokenV2_2(_n.usdc);
    usdc.initialize("USD Coin", "USDC", "USD", 6, broadcaster, broadcaster, broadcaster, broadcaster);
    usdc.initializeV2("USD Coin");
    usdc.initializeV2_1(broadcaster);
    usdc.initializeV2_2(new address[](0), "USDC");
    usdc.configureMinter(broadcaster, type(uint256).max);
  }

  function _deployCurveThreePool(DefiNetwork memory _n) internal {
    _n.curveThreePoolToken = _deployMainnetCopy(
      "curve_3crv", abi.encode(string("Curve.fi DAI/USDC/USDT"), string("3Crv"), uint256(18), uint256(0))
    );
    address[3] memory coins = [_n.dai, _n.usdc, _n.usdt];
    _n.curveThreePool = _deployMainnetCopy(
      "curve_3pool", abi.encode(broadcaster, coins, _n.curveThreePoolToken, CURVE_A, CURVE_FEE, CURVE_ADMIN_FEE)
    );
    ICurveToken(_n.curveThreePoolToken).set_minter(_n.curveThreePool);

    uint256[3] memory seed;
    for (uint256 i; i < 3; ++i) {
      uint256 unit = 10 ** IERC20Metadata(coins[i]).decimals();
      seed[i] = CURVE_SEED_PER_COIN * unit;
      uint256 funds = seed[i] + TEST_FUNDS_PER_STABLECOIN * unit;
      if (i == 0) _fundDai(_n, funds);
      if (i == 1) _fundUsdc(_n, funds);
      if (i == 2) _fundUsdt(_n, funds);
      IERC20(coins[i]).forceApprove(_n.curveThreePool, seed[i]);
    }
    ICurveStableSwap3Pool(_n.curveThreePool).add_liquidity(seed, 0);
  }

  function _deployUsdcWethPool(DefiNetwork memory _n, uint256 _rangeWeth) internal {
    INonfungiblePositionManager positionManager = INonfungiblePositionManager(_n.uniswapV3PositionManager);
    (address token0, address token1) = _n.usdc < _n.weth ? (_n.usdc, _n.weth) : (_n.weth, _n.usdc);
    uint160 sqrtPriceX96 = _usdcWethSqrtPriceX96(_n);
    _n.uniswapV3UsdcWethPool =
      positionManager.createAndInitializePoolIfNecessary(token0, token1, _n.uniswapV3UsdcWethPoolFee, sqrtPriceX96);
    IERC20(_n.usdc).forceApprove(address(positionManager), type(uint256).max);
    IERC20(_n.weth).forceApprove(address(positionManager), type(uint256).max);

    IUniswapV3Pool pool = IUniswapV3Pool(_n.uniswapV3UsdcWethPool);
    int24 tickSpacing = pool.tickSpacing();
    _mintUsdcWethPosition(
      _n, TickMath.minUsableTick(tickSpacing), TickMath.maxUsableTick(tickSpacing), USDC_WETH_FULL_RANGE_WETH
    );
    (int24 tickLower, int24 tickUpper) = _usdcWethRange(_n, sqrtPriceX96, tickSpacing);
    _mintUsdcWethPosition(_n, tickLower, tickUpper, _rangeWeth);
  }

  function _deployEthFeeAssetPool(DefiNetwork memory _n, FeeAssetHandler _handler, uint256 _feeAssetPerEth) internal {
    PoolKey memory key = DefiNetworkFile.ethFeeAssetPoolKey(_n);
    address feeAsset = _n.uniswapV4EthFeeAssetPool.feeAsset;
    IPoolManager poolManager = IPoolManager(_n.uniswapV4PoolManager);
    (uint160 sqrtPriceX96, int24 tick,,) = poolManager.getSlot0(PoolIdLibrary.toId(key));
    if (sqrtPriceX96 == 0) {
      uint256 feeAssetUnitsPerEth = _feeAssetPerEth * 10 ** IERC20Metadata(feeAsset).decimals();
      tick = poolManager.initialize(key, Math.sqrt(Math.mulDiv(feeAssetUnitsPerEth, 1 << 192, 1 ether)).toUint160());
    }

    uint256 amount = _mintFeeAsset(_handler);
    IERC20(feeAsset).forceApprove(_n.uniswapPermit2, amount);
    IPermit2Approve(_n.uniswapPermit2)
      .approve(feeAsset, _n.uniswapV4PositionManager, amount.toUint160(), (block.timestamp + DEADLINE_DELAY).toUint48());

    int24 tickUpper = _floorTick(tick, key.tickSpacing);
    int24 tickLower = tickUpper - ETH_FEE_ASSET_BAND_WIDTH_TICKS;
    uint128 liquidity = LiquidityAmounts.getLiquidityForAmount1(
      TickMath.getSqrtPriceAtTick(tickLower), TickMath.getSqrtPriceAtTick(tickUpper), amount
    );
    bytes[] memory params = new bytes[](2);
    params[0] =
      abi.encode(key, tickLower, tickUpper, uint256(liquidity), uint128(0), amount.toUint128(), broadcaster, bytes(""));
    params[1] = abi.encode(key.currency0, key.currency1);
    IV4PositionManager(_n.uniswapV4PositionManager)
      .modifyLiquidities(
        abi.encode(abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR)), params),
        block.timestamp + DEADLINE_DELAY
      );
  }

  function _mintFeeAsset(FeeAssetHandler _handler) internal returns (uint256 amount) {
    IMulticall3.Call3[] memory calls = new IMulticall3.Call3[](FEE_ASSET_HANDLER_MINTS);
    for (uint256 i; i < FEE_ASSET_HANDLER_MINTS; ++i) {
      calls[i] = IMulticall3.Call3({
        target: address(_handler), allowFailure: false, callData: abi.encodeCall(FeeAssetHandler.mint, (broadcaster))
      });
    }
    IMulticall3(MULTICALL3).aggregate3(calls);
    amount = FEE_ASSET_HANDLER_MINTS * _handler.mintAmount();
  }

  function _deployMainnetCopy(string memory _name, bytes memory _constructorArgs) internal returns (address deployed) {
    string memory json = vm.readFile(string.concat("defi/mainnet_bytecode/", _name, ".json"));
    bytes memory initCode = bytes.concat(vm.parseJsonBytes(json, ".initCode"), _constructorArgs);
    assembly ("memory-safe") {
      deployed := create(0, add(initCode, 0x20), mload(initCode))
    }
    require(deployed != address(0), DeploySepoliaDefi__DeployFailed(_name));
    bytes32 codeHash = deployed.codehash;
    require(
      codeHash == vm.parseJsonBytes32(json, ".runtimeCodeHash"), DeploySepoliaDefi__RuntimeCodeMismatch(_name, codeHash)
    );
    console.log(_name, deployed);
  }
}
