// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {console} from "forge-std/console.sol";

import {EthUsdMinOutLib} from "@periphery/EthUsdMinOutLib.sol";
import {ThreePoolLib, POOL3_DAI_IDX, POOL3_USDC_IDX, POOL3_USDT_IDX} from "@periphery/ThreePoolLib.sol";
import {UniversalRouterLib} from "@periphery/fpc_funder/UniversalRouterLib.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {SwapEscrow} from "@periphery/swap_on_withdraw_feature/SwapEscrow.sol";
import {SwapEscrowFactory} from "@periphery/swap_on_withdraw_feature/SwapEscrowFactory.sol";

import {DefiNetwork, DefiNetworkFile, EthFeeAssetPool} from "../DefiNetwork.sol";
import {SepoliaDefiScript} from "./SepoliaDefiScript.sol";

contract SmokeSepoliaDefi is SepoliaDefiScript {
  using SafeERC20 for IERC20;

  error SmokeSepoliaDefi__WrongFactory(address factoryDai, address networkDai);
  error SmokeSepoliaDefi__NoOutput(string route);

  uint256 internal constant SWEEP_WHOLE_TOKENS = 100;
  uint256 internal constant SWAP_ON_WITHDRAW_DAI = 50e18;
  uint256 internal constant FEE_ASSET_ROUTE_DAI = 20e18;

  function run() external {
    DefiNetwork memory n = DefiNetworkFile.read(NETWORK);
    DefiNetworkFile.requireMatchesChain(n);
    SwapEscrowFactory factory = SwapEscrowFactory(_envAddress("OXIDE_SWAP_ESCROW_FACTORY"));
    require(address(factory.DAI()) == n.dai, SmokeSepoliaDefi__WrongFactory(address(factory.DAI()), n.dai));

    _startBroadcast();
    _sweepToDai(n, n.usdc, POOL3_USDC_IDX, "USDC deposit sweep");
    _sweepToDai(n, n.usdt, POOL3_USDT_IDX, "USDT deposit sweep");
    SwapEscrow implementation = SwapEscrow(payable(factory.IMPLEMENTATION()));
    _swapOnWithdraw(n, factory, implementation.ROUTE_USDC(), "swap on withdraw to USDC");
    _swapOnWithdraw(n, factory, implementation.ROUTE_USDT(), "swap on withdraw to USDT");
    _swapOnWithdraw(n, factory, implementation.ROUTE_ETH(), "swap on withdraw to ETH");
    _buyFeeAsset(n, implementation.ETH_MAX_SLIPPAGE_BPS());
    vm.stopBroadcast();
  }

  function _sweepToDai(DefiNetwork memory _n, address _token, int128 _poolIndex, string memory _route) internal {
    uint256 amount = SWEEP_WHOLE_TOKENS * 10 ** IERC20Metadata(_token).decimals();
    if (_token == _n.usdc) _fundUsdc(_n, amount);
    else _fundUsdt(_n, amount);
    uint256 minDy =
      (amount
        * ThreePoolLib.STABLE_TO_DAI_DECIMAL_SCALE
        * (ThreePoolLib.BPS_DENOMINATOR - ThreePoolLib.SWAP_MAX_SLIPPAGE_BPS)) / ThreePoolLib.BPS_DENOMINATOR;
    uint256 daiBefore = IERC20(_n.dai).balanceOf(broadcaster);
    IERC20(_token).forceApprove(_n.curveThreePool, amount);
    ICurve3Pool(_n.curveThreePool).exchange(_poolIndex, POOL3_DAI_IDX, amount, minDy);
    _logOutput(_route, IERC20(_n.dai).balanceOf(broadcaster) - daiBefore);
  }

  function _swapOnWithdraw(DefiNetwork memory _n, SwapEscrowFactory _factory, uint8 _route, string memory _name)
    internal
  {
    SwapEscrow.Args memory args = SwapEscrow.Args({
      route: _route,
      recipient: broadcaster,
      recoveryCommitment: keccak256(abi.encode(broadcaster, "oxide sepolia defi smoke")),
      relayerTip: 0,
      nonce: keccak256(abi.encode(block.timestamp, _route))
    });
    address escrow = _factory.predictEscrowAddress(args);
    _fundDai(_n, SWAP_ON_WITHDRAW_DAI);
    IERC20(_n.dai).safeTransfer(escrow, SWAP_ON_WITHDRAW_DAI);
    _factory.deployAndExecute(args);
    require(IERC20(_n.dai).balanceOf(escrow) == 0, SmokeSepoliaDefi__NoOutput(_name));
    console.log(_name, "ok, escrow", escrow);
  }

  function _buyFeeAsset(DefiNetwork memory _n, uint256 _ethMaxSlippageBps) internal {
    _fundDai(_n, FEE_ASSET_ROUTE_DAI);
    uint256 usdcBefore = IERC20(_n.usdc).balanceOf(broadcaster);
    IERC20(_n.dai).forceApprove(_n.curveThreePool, FEE_ASSET_ROUTE_DAI);
    ICurve3Pool(_n.curveThreePool).exchange(POOL3_DAI_IDX, POOL3_USDC_IDX, FEE_ASSET_ROUTE_DAI, 0);
    uint256 usdcAmount = IERC20(_n.usdc).balanceOf(broadcaster) - usdcBefore;
    uint256 ethMinOut =
      EthUsdMinOutLib.ethMinOut(AggregatorV3Interface(_n.ethUsdFeed), FEE_ASSET_ROUTE_DAI, _ethMaxSlippageBps);
    IERC20(_n.usdc).safeTransfer(_n.uniswapUniversalRouter, usdcAmount);

    EthFeeAssetPool memory pool = _n.uniswapV4EthFeeAssetPool;
    bytes[] memory inputs = new bytes[](3);
    inputs[0] = UniversalRouterLib.v3SwapExactInInput(
      ActionConstants.ADDRESS_THIS,
      usdcAmount,
      ethMinOut,
      abi.encodePacked(_n.usdc, _n.uniswapV3UsdcWethPoolFee, _n.weth)
    );
    inputs[1] = UniversalRouterLib.unwrapWethInput(ActionConstants.ADDRESS_THIS, ethMinOut);
    inputs[2] = UniversalRouterLib.v4SwapAllInput(address(0), pool.feeAsset, 0, pool.fee, pool.tickSpacing, pool.hooks);
    uint256 feeAssetBefore = IERC20(pool.feeAsset).balanceOf(broadcaster);
    IUniversalRouter(_n.uniswapUniversalRouter)
      .execute(
        abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN), uint8(Commands.UNWRAP_WETH), uint8(Commands.V4_SWAP)),
        inputs,
        block.timestamp + DEADLINE_DELAY
      );
    _logOutput("fee asset funding route", IERC20(pool.feeAsset).balanceOf(broadcaster) - feeAssetBefore);
  }

  function _logOutput(string memory _route, uint256 _output) internal pure {
    require(_output > 0, SmokeSepoliaDefi__NoOutput(_route));
    console.log(_route, "ok, output", _output);
  }
}
