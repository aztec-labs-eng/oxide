// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";

import {DAI, USDC, USDT} from "@periphery/Pool.sol";
import {UniversalRouterLib} from "@periphery/fpc_funder/UniversalRouterLib.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

/// @notice Live check of the zero-min-out assumption in `SwapEscrow`, `FPCFunderDAI` and `Pool._swapToDai`: for
///         each hop, sandwich a cap-size swap behind a ladder of front-runs and derive the smallest input at which
///         the attack breaks even; it must be at least `MIN_MARGIN` caps. Runs on mainnet at the latest block and
///         reverts, rather than skips, when `INFURA_API_KEY` is not set, so a missing key in CI is a red run:
///
///           INFURA_API_KEY=... forge test --match-path test/fork/SwapRouteDepth.live.t.sol -vv
contract SwapRouteDepthLiveTest is Test {
  using SafeERC20 for IERC20;

  address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
  IUniversalRouter internal constant UNIVERSAL_ROUTER = IUniversalRouter(0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af);
  /// @dev The Curve 3pool `Pool.sol` pins.
  ICurve3Pool internal constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);

  /// @dev The cap the break-even margin was measured at. `setUp` fails on a mismatch so a cap change forces the
  ///      margin to be re-evaluated.
  uint256 internal constant MEASURED_CAP = 2583e18;
  uint256 internal constant CAP_18 = OxideConstants.TX_AMOUNT_CAP;
  uint256 internal constant CAP_6 = CAP_18 / 1e12;
  /// @dev Required break-even input, in caps. Bundling several escrows in one block lowers the effective margin.
  uint256 internal constant MIN_MARGIN = 3;

  address internal attacker = makeAddr("attacker");
  address internal victim = makeAddr("victim");

  function setUp() public {
    assertEq(CAP_18, MEASURED_CAP, "TX_AMOUNT_CAP changed: re-measure the sandwich margin and update MEASURED_CAP");
    // `envString` reverts when the variable is unset: this suite must never pass by not running.
    string memory key = vm.envString("INFURA_API_KEY");
    vm.createSelectFork(string.concat("https://mainnet.infura.io/v3/", key));
    console2.log("mainnet block", block.number);
  }

  function test_ThreePoolDaiToUsdcSandwichBreaksEvenFarAboveCap() external {
    _assertCurveMargin(0, 1, address(DAI), address(USDC), CAP_18, "3pool DAI->USDC");
  }

  function test_ThreePoolDaiToUsdtSandwichBreaksEvenFarAboveCap() external {
    _assertCurveMargin(0, 2, address(DAI), address(USDT), CAP_18, "3pool DAI->USDT");
  }

  function test_ThreePoolUsdcToDaiSandwichBreaksEvenFarAboveCap() external {
    _assertCurveMargin(1, 0, address(USDC), address(DAI), CAP_6, "3pool USDC->DAI");
  }

  function test_ThreePoolUsdtToDaiSandwichBreaksEvenFarAboveCap() external {
    _assertCurveMargin(2, 0, address(USDT), address(DAI), CAP_6, "3pool USDT->DAI");
  }

  function test_UsdcWethSandwichBreaksEvenFarAboveCap() external {
    uint256[6] memory ladder =
      [uint256(1_000_000e6), 5_000_000e6, 20_000_000e6, 50_000_000e6, 100_000_000e6, 300_000_000e6];
    uint256 breakEven = type(uint256).max;
    (uint256 normalOut,) = _v3Sandwich(0, CAP_6);
    for (uint256 i = 0; i < ladder.length; i++) {
      (uint256 victimOut, int256 net) = _v3Sandwich(ladder[i], CAP_6);
      uint256 candidate = _breakEven(normalOut, victimOut, net, CAP_6);
      if (candidate < breakEven) breakEven = candidate;
    }
    console2.log("v3 USDC/WETH 0.05%: break-even input USD (6 dec)", breakEven, "cap", CAP_6);
    assertGe(breakEven, MIN_MARGIN * CAP_6);
  }

  function _assertCurveMargin(
    int128 idxIn,
    int128 idxOut,
    address tokenIn,
    address tokenOut,
    uint256 cap,
    string memory name
  ) internal {
    // Multiples of the cap; the top rungs drain the output side of the pool (USDC ~$31M, DAI ~$37M, USDT ~$91M).
    uint32[8] memory ladder = [uint32(2000), 4000, 8000, 12_000, 16_000, 24_000, 40_000, 60_000];
    uint256 breakEven = type(uint256).max;
    (uint256 normalOut,) = _curveSandwich(idxIn, idxOut, tokenIn, tokenOut, 0, cap);
    for (uint256 i = 0; i < ladder.length; i++) {
      (uint256 victimOut, int256 net) = _curveSandwich(idxIn, idxOut, tokenIn, tokenOut, cap * ladder[i], cap);
      uint256 candidate = _breakEven(normalOut, victimOut, net, cap);
      if (candidate < breakEven) breakEven = candidate;
    }
    console2.log(name, ": break-even input (input token units)", breakEven);
    console2.log("  cap", cap, "margin x", breakEven / cap);
    assertGe(breakEven, MIN_MARGIN * cap);
  }

  /// @dev Input at which the take (valued at the victim's unmanipulated rate) equals the round-trip cost.
  function _breakEven(uint256 normalOut, uint256 victimOut, int256 net, uint256 victimIn)
    internal
    pure
    returns (uint256)
  {
    if (victimOut >= normalOut) return type(uint256).max;
    uint256 takeOut = normalOut - victimOut;
    uint256 takeIn = (takeOut * victimIn) / normalOut;
    if (net >= int256(takeIn)) return 0; // the attacker profits already at this victim size
    uint256 cost = uint256(int256(takeIn) - net);
    return (cost * victimIn) / takeIn;
  }

  function _curveSandwich(
    int128 idxIn,
    int128 idxOut,
    address tokenIn,
    address tokenOut,
    uint256 frontRun,
    uint256 victimAmount
  ) internal returns (uint256 victimOut, int256 net) {
    uint256 snap = vm.snapshotState();
    deal(tokenIn, attacker, frontRun);
    deal(tokenIn, victim, victimAmount);
    uint256 acquired = 0;
    if (frontRun > 0) acquired = _curveSwap(attacker, tokenIn, idxIn, idxOut, tokenOut, frontRun);
    victimOut = _curveSwap(victim, tokenIn, idxIn, idxOut, tokenOut, victimAmount);
    uint256 back = 0;
    if (acquired > 0) back = _curveSwap(attacker, tokenOut, idxOut, idxIn, tokenIn, acquired);
    net = int256(back) - int256(frontRun);
    vm.revertToState(snap);
  }

  function _curveSwap(address who, address tokenIn, int128 i, int128 j, address tokenOut, uint256 dx)
    internal
    returns (uint256 out)
  {
    uint256 before = IERC20(tokenOut).balanceOf(who);
    vm.startPrank(who);
    IERC20(tokenIn).forceApprove(address(THREE_POOL), dx);
    THREE_POOL.exchange(i, j, dx, 0);
    vm.stopPrank();
    out = IERC20(tokenOut).balanceOf(who) - before;
  }

  function _v3Sandwich(uint256 frontRun, uint256 victimAmount) internal returns (uint256 victimOut, int256 net) {
    bytes memory path = abi.encodePacked(address(USDC), uint24(500), WETH);
    bytes memory back = abi.encodePacked(WETH, uint24(500), address(USDC));
    uint256 snap = vm.snapshotState();
    deal(address(USDC), attacker, frontRun);
    deal(address(USDC), victim, victimAmount);
    uint256 acquired = 0;
    if (frontRun > 0) acquired = _v3Swap(attacker, address(USDC), WETH, path, frontRun);
    victimOut = _v3Swap(victim, address(USDC), WETH, path, victimAmount);
    uint256 backOut = 0;
    if (acquired > 0) backOut = _v3Swap(attacker, WETH, address(USDC), back, acquired);
    net = int256(backOut) - int256(frontRun);
    vm.revertToState(snap);
  }

  function _v3Swap(address who, address tokenIn, address tokenOut, bytes memory path, uint256 amountIn)
    internal
    returns (uint256 out)
  {
    uint256 before = IERC20(tokenOut).balanceOf(who);
    vm.startPrank(who);
    IERC20(tokenIn).safeTransfer(address(UNIVERSAL_ROUTER), amountIn);
    bytes memory commands = abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN));
    bytes[] memory inputs = new bytes[](1);
    inputs[0] = UniversalRouterLib.v3SwapExactInInput(who, amountIn, path);
    UNIVERSAL_ROUTER.execute(commands, inputs, block.timestamp);
    vm.stopPrank();
    out = IERC20(tokenOut).balanceOf(who) - before;
  }
}
