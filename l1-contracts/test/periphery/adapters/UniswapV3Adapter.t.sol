// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {stdError} from "forge-std/StdError.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";
import {BytesLib} from "@uniswap/universal-router/contracts/modules/uniswap/v3/BytesLib.sol";
import {Errors} from "@periphery/Errors.sol";
import {UniswapV3Adapter} from "@periphery/adapters/UniswapV3Adapter.sol";
import {MockUniversalRouter} from "@test/mocks/MockUniversalRouter.sol";

contract UniswapV3AdapterTest is Test {
  uint256 internal constant MAX = type(uint256).max;
  uint256 internal constant AMOUNT_IN = 1000e18;
  uint256 internal constant RATE = 4e14;
  uint24 internal constant POOL_FEE = 500;
  uint256 internal constant AMOUNT_OUT = 0.1e18;
  uint256 internal constant EXACT_OUT_AMOUNT_IN = 250e18;
  uint256 internal constant FIXED_AMOUNT_IN = 300e18;
  uint256 internal constant FIXED_MAX_IN = 400e18;

  TestERC20 internal tokenIn;
  TestERC20 internal tokenOut;
  MockUniversalRouter internal router;
  UniswapV3Adapter internal adapter;
  address internal recipient = makeAddr("recipient");

  function setUp() external {
    tokenIn = new TestERC20("In", "IN", address(this));
    tokenOut = new TestERC20("Out", "OUT", address(this));
    router = new MockUniversalRouter();
    router.setRate(address(tokenOut), RATE);
    tokenOut.mint(address(router), 1_000_000e18);
    adapter = new UniswapV3Adapter(IUniversalRouter(address(router)));
  }

  function test_TheRouterReceivesTheTokenInAndTheRecipientGetsTheOutput() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    adapter.uniswapV3ExactIn(_path(), AMOUNT_IN, 0, recipient);

    assertEq(tokenIn.balanceOf(address(router)), AMOUNT_IN);
    assertEq(tokenIn.balanceOf(address(adapter)), 0);
    assertEq(tokenOut.balanceOf(recipient), (AMOUNT_IN * RATE) / 1e18);
  }

  function test_TheRouterGetsOneExactInCommandWithTheRightInputs() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);
    uint256 minOut = (AMOUNT_IN * RATE) / 1e18;

    adapter.uniswapV3ExactIn(_path(), MAX, minOut, recipient);

    assertEq(router.lastCommands(), abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN)));
    assertEq(router.lastDeadline(), block.timestamp);
    assertEq(router.inputCount(), 1);
    (address routerRecipient, uint256 amountIn, uint256 amountOutMinimum, bytes memory path, bool payerIsUser) =
      abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(routerRecipient, recipient);
    assertEq(amountIn, AMOUNT_IN);
    assertEq(amountOutMinimum, minOut);
    assertEq(path, _path());
    assertFalse(payerIsUser);
  }

  function test_AFixedAmountLeavesTheRestInTheAdapter() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    adapter.uniswapV3ExactIn(_path(), FIXED_AMOUNT_IN, 0, recipient);

    assertEq(tokenIn.balanceOf(address(router)), FIXED_AMOUNT_IN);
    assertEq(tokenIn.balanceOf(address(adapter)), AMOUNT_IN - FIXED_AMOUNT_IN);
  }

  function test_AMultiHopPathTakesTheFirstTokenIn() external {
    TestERC20 middle = new TestERC20("Mid", "MID", address(this));
    tokenIn.mint(address(adapter), AMOUNT_IN);
    bytes memory path = abi.encodePacked(address(tokenIn), POOL_FEE, address(middle), POOL_FEE, address(tokenOut));

    adapter.uniswapV3ExactIn(path, MAX, 0, recipient);

    assertEq(tokenIn.balanceOf(address(router)), AMOUNT_IN);
    assertEq(tokenOut.balanceOf(recipient), (AMOUNT_IN * RATE) / 1e18);
  }

  function test_TheRouterMinOutMissReverts() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    vm.expectRevert(bytes("MockUniversalRouter: too little received"));
    adapter.uniswapV3ExactIn(_path(), MAX, (AMOUNT_IN * RATE) / 1e18 + 1, recipient);
  }

  function test_APathShorterThanAnAddressReverts() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    vm.expectRevert(BytesLib.SliceOutOfBounds.selector);
    adapter.uniswapV3ExactIn(_shortPath(), MAX, 0, recipient);
  }

  function test_AZeroRecipientReverts() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    vm.expectRevert(Errors.CoreAdapter__ZeroRecipient.selector);
    adapter.uniswapV3ExactIn(_path(), MAX, 0, address(0));
  }

  function test_ExactOutPaysTheExactAmountAndReturnsTheRestToTheAdapter() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    adapter.uniswapV3ExactOut(_exactOutPath(), AMOUNT_OUT, MAX, recipient);

    assertEq(tokenOut.balanceOf(recipient), AMOUNT_OUT);
    assertEq(tokenIn.balanceOf(address(adapter)), AMOUNT_IN - EXACT_OUT_AMOUNT_IN);
    assertEq(tokenIn.balanceOf(address(router)), 0);
  }

  function test_ExactOutSendsASwapAndASweepBackToTheAdapter() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    adapter.uniswapV3ExactOut(_exactOutPath(), AMOUNT_OUT, MAX, recipient);

    assertEq(router.lastCommands(), abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_OUT), uint8(Commands.SWEEP)));
    assertEq(router.lastDeadline(), block.timestamp);
    assertEq(router.inputCount(), 2);
    (address routerRecipient, uint256 amountOut, uint256 amountInMaximum, bytes memory path, bool payerIsUser) =
      abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(routerRecipient, recipient);
    assertEq(amountOut, AMOUNT_OUT);
    assertEq(amountInMaximum, AMOUNT_IN);
    assertEq(path, _exactOutPath());
    assertFalse(payerIsUser);
    (address token, address sweepRecipient, uint256 amountMinimum) =
      abi.decode(router.inputAt(1), (address, address, uint256));
    assertEq(token, address(tokenIn));
    assertEq(sweepRecipient, address(adapter));
    assertEq(amountMinimum, 0);
  }

  function test_ExactOutWithAFixedMaxInLeavesTheRestInTheAdapter() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    adapter.uniswapV3ExactOut(_exactOutPath(), AMOUNT_OUT, FIXED_MAX_IN, recipient);

    (,, uint256 amountInMaximum,,) = abi.decode(router.inputAt(0), (address, uint256, uint256, bytes, bool));
    assertEq(amountInMaximum, FIXED_MAX_IN);
    assertEq(tokenOut.balanceOf(recipient), AMOUNT_OUT);
    assertEq(tokenIn.balanceOf(address(adapter)), AMOUNT_IN - EXACT_OUT_AMOUNT_IN);
  }

  function test_ExactOutAboveTheMaxInReverts() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    vm.expectRevert(bytes("MockUniversalRouter: too much requested"));
    adapter.uniswapV3ExactOut(_exactOutPath(), AMOUNT_OUT, EXACT_OUT_AMOUNT_IN - 1, recipient);
  }

  function test_ExactOutWithAPathShorterThanAnAddressReverts() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    vm.expectRevert(stdError.arithmeticError);
    adapter.uniswapV3ExactOut(_shortPath(), AMOUNT_OUT, MAX, recipient);
  }

  function test_ExactOutToAZeroRecipientReverts() external {
    tokenIn.mint(address(adapter), AMOUNT_IN);

    vm.expectRevert(Errors.CoreAdapter__ZeroRecipient.selector);
    adapter.uniswapV3ExactOut(_exactOutPath(), AMOUNT_OUT, MAX, address(0));
  }

  function test_ExactOutTakesTheTokenInFromTheEndOfAMultiHopPath() external {
    TestERC20 middle = new TestERC20("Mid", "MID", address(this));
    tokenIn.mint(address(adapter), AMOUNT_IN);
    bytes memory path = abi.encodePacked(address(tokenOut), POOL_FEE, address(middle), POOL_FEE, address(tokenIn));

    adapter.uniswapV3ExactOut(path, AMOUNT_OUT, MAX, recipient);

    assertEq(tokenOut.balanceOf(recipient), AMOUNT_OUT);
    assertEq(tokenIn.balanceOf(address(adapter)), AMOUNT_IN - EXACT_OUT_AMOUNT_IN);
    assertEq(tokenIn.balanceOf(address(router)), 0);
  }

  function _path() internal view returns (bytes memory) {
    return abi.encodePacked(address(tokenIn), POOL_FEE, address(tokenOut));
  }

  function _exactOutPath() internal view returns (bytes memory) {
    return abi.encodePacked(address(tokenOut), POOL_FEE, address(tokenIn));
  }

  function _shortPath() internal view returns (bytes memory) {
    return abi.encodePacked(bytes19(bytes20(address(tokenIn))));
  }
}
