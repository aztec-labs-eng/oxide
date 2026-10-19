// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IERC20 as OzIERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";

import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {DAI, USDC, USDT} from "@periphery/ThreePoolLib.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {IUniswapV2Pair} from "@uniswap/v2-core/contracts/interfaces/IUniswapV2Pair.sol";
import {SwapExecutor} from "@periphery/swap_on_withdraw_feature/SwapExecutor.sol";

import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";

contract SwapExecutorForkPortal {
  address public immutable UNDERLYING;

  constructor(address _underlying) {
    UNDERLYING = _underlying;
  }
}

contract SwapExecutorRoutesForkTest is MainnetForkFixture {
  address internal constant UNIVERSAL_ROUTER = 0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af;
  address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
  ICurve3Pool internal constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);
  AggregatorV3Interface internal constant ETH_USD_FEED =
    AggregatorV3Interface(0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419);
  IUniswapV2Pair internal constant DAI_WETH_PAIR = IUniswapV2Pair(0xA478c2975Ab1Ea89e8196811F51A7B7Ade33eB11);

  uint8 internal constant ROUTE_USDC = 0;
  uint8 internal constant ROUTE_USDT = 1;
  uint8 internal constant ROUTE_ETH = 2;
  uint8 internal constant ROUTE_DAI = 3;

  uint256 internal constant AMOUNT = 2500e18;
  uint256 internal constant TIP = 5e18;
  uint256 internal constant SWAPPED = AMOUNT - TIP;
  uint256 internal constant DAI_FOR_GAS = 50e18;

  uint256 internal constant ETH_OUT_BAND_LOW = 1.308e18;
  uint256 internal constant ETH_OUT_BAND_HIGH = 1.348e18;

  SwapExecutorForkPortal internal forkPortal;
  SwapExecutor internal executor;
  address internal relayer = makeAddr("relayer");
  address internal recipient = makeAddr("recipient");

  function setUp() public override {
    _selectMainnetFork();
    forkPortal = new SwapExecutorForkPortal(address(DAI));
    executor = new SwapExecutor{salt: keccak256("swap-executor-routes-fork")}(
      IOxidePortal(address(forkPortal)),
      OzIERC20(address(DAI)),
      address(USDC),
      address(USDT),
      WETH,
      IUniversalRouter(UNIVERSAL_ROUTER),
      THREE_POOL,
      ETH_USD_FEED,
      DAI_WETH_PAIR
    );
  }

  function test_GivenUsdcRoute_WhenExecuted_ThenNearParityUsdcToRecipient() external {
    _execute(ROUTE_USDC, 0);

    uint256 usdcOut = USDC.balanceOf(recipient);
    assertGt(usdcOut, 2482e6);
    assertLt(usdcOut, 2508e6);
    _assertTipPaidAndNothingSticks();
  }

  function test_GivenUsdtRoute_WhenExecuted_ThenNearParityUsdtToRecipient() external {
    _execute(ROUTE_USDT, 0);

    uint256 usdtOut = USDT.balanceOf(recipient);
    assertGt(usdtOut, 2470e6);
    assertLt(usdtOut, 2520e6);
    _assertTipPaidAndNothingSticks();
  }

  function test_GivenEthRoute_WhenExecuted_ThenSpotConsistentEthToRecipient() external {
    _execute(ROUTE_ETH, 0);

    assertGt(recipient.balance, ETH_OUT_BAND_LOW);
    assertLt(recipient.balance, ETH_OUT_BAND_HIGH);
    _assertTipPaidAndNothingSticks();
  }

  function test_GivenUsdcRouteAndDaiForGas_WhenExecuted_ThenUsdcAndPairPricedEthToRecipient() external {
    uint256 expectedEthOut = _pairEthOut(DAI_FOR_GAS);

    _execute(ROUTE_USDC, DAI_FOR_GAS);

    assertEq(recipient.balance, expectedEthOut);
    uint256 usdcOut = USDC.balanceOf(recipient);
    assertGt(usdcOut, 2432e6);
    assertLt(usdcOut, 2458e6);
    _assertTipPaidAndNothingSticks();
  }

  function test_GivenDaiRouteAndDaiForGas_WhenExecuted_ThenDaiAndPairPricedEthToRecipient() external {
    uint256 expectedEthOut = _pairEthOut(DAI_FOR_GAS);

    _execute(ROUTE_DAI, DAI_FOR_GAS);

    assertEq(recipient.balance, expectedEthOut);
    assertEq(DAI.balanceOf(recipient), SWAPPED - DAI_FOR_GAS);
    _assertTipPaidAndNothingSticks();
  }

  function _execute(uint8 _route, uint256 _daiForGas) internal {
    bytes memory userPayload =
      abi.encodePacked(_route, recipient, uint128(_daiForGas), uint128(0), keccak256("recovery"), uint128(TIP));
    deal(address(DAI), address(executor), AMOUNT);

    vm.prank(address(forkPortal));
    executor.execute(IExecutor.Flow.Withdrawal, AMOUNT, userPayload, abi.encodePacked(relayer));
  }

  function _pairEthOut(uint256 _daiIn) internal view returns (uint256) {
    (uint256 daiReserve, uint256 wethReserve,) = DAI_WETH_PAIR.getReserves();
    uint256 amountInAfterFee = _daiIn * 997;
    return (amountInAfterFee * wethReserve) / (daiReserve * 1000 + amountInAfterFee);
  }

  function _assertTipPaidAndNothingSticks() internal view {
    assertEq(DAI.balanceOf(relayer), TIP);
    assertEq(DAI.balanceOf(address(executor)), 0);
    assertEq(USDC.balanceOf(address(executor)), 0);
    assertEq(USDT.balanceOf(address(executor)), 0);
    assertEq(OzIERC20(WETH).balanceOf(address(executor)), 0);
    assertEq(address(executor).balance, 0);
    assertEq(DAI.balanceOf(UNIVERSAL_ROUTER), 0);
    assertEq(OzIERC20(WETH).balanceOf(UNIVERSAL_ROUTER), 0);
    assertEq(UNIVERSAL_ROUTER.balance, 0);
  }
}
