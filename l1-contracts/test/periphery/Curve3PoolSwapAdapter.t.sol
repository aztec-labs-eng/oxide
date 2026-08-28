// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {Curve3PoolSwapAdapter} from "@periphery/Curve3PoolSwapAdapter.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {IDepositSwapAdapter} from "@periphery/interfaces/IDepositSwapAdapter.sol";
import {Errors} from "@periphery/Errors.sol";

contract MockCurve3Pool is ICurve3Pool {
  using SafeERC20 for IERC20;

  IERC20[3] internal tokens;
  uint256 internal outputAmount;
  uint256 public observedAllowance;
  address public observedOwner;
  Curve3PoolSwapAdapter public reentryTarget;
  bool public reentryRejected;

  constructor(IERC20 _token0, IERC20 _token1, IERC20 _token2) {
    tokens = [_token0, _token1, _token2];
  }

  function setOutputAmount(uint256 _outputAmount) external {
    outputAmount = _outputAmount;
  }

  function setReentryTarget(Curve3PoolSwapAdapter _target) external {
    reentryTarget = _target;
  }

  function coins(uint256 _index) external view returns (address) {
    return address(tokens[_index]);
  }

  function exchange(int128 _inputIndex, int128 _outputIndex, uint256 _amountIn, uint256) external {
    IERC20 input = tokens[uint256(uint128(_inputIndex))];
    IERC20 output = tokens[uint256(uint128(_outputIndex))];
    observedOwner = msg.sender;
    observedAllowance = input.allowance(msg.sender, address(this));
    if (address(reentryTarget) != address(0)) {
      (bool ok, bytes memory data) = address(reentryTarget).call(abi.encodeCall(IDepositSwapAdapter.swap, (1)));
      reentryRejected = !ok && bytes4(data) == ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector;
    }
    input.safeTransferFrom(msg.sender, address(this), _amountIn);
    output.safeTransfer(msg.sender, outputAmount);
  }
}

contract Curve3PoolSwapAdapterTest is Test {
  TestERC20 internal input;
  TestERC20 internal output;
  TestERC20 internal other;
  MockCurve3Pool internal pool;
  Curve3PoolSwapAdapter internal adapter;

  function setUp() public {
    input = new TestERC20("Input", "IN", address(this));
    output = new TestERC20("Output", "OUT", address(this));
    other = new TestERC20("Other", "OTH", address(this));
    pool = new MockCurve3Pool(input, output, other);
    adapter = new Curve3PoolSwapAdapter(input, output, pool, 0, 1);
    output.mint(address(pool), 1000 ether);
  }

  function test_constructorRejectsZeroToken() external {
    vm.expectRevert(Errors.Curve3PoolSwapAdapter__InvalidToken.selector);
    new Curve3PoolSwapAdapter(IERC20(address(0)), output, pool, 0, 1);
  }

  function test_constructorRejectsPoolWithoutCode() external {
    vm.expectRevert(Errors.Curve3PoolSwapAdapter__InvalidPool.selector);
    new Curve3PoolSwapAdapter(input, output, ICurve3Pool(makeAddr("pool")), 0, 1);
  }

  function test_constructorRejectsInvalidIndices() external {
    vm.expectRevert(Errors.Curve3PoolSwapAdapter__InvalidIndex.selector);
    new Curve3PoolSwapAdapter(input, output, pool, 0, 0);
  }

  function test_constructorRejectsCoinMismatch() external {
    vm.expectRevert(Errors.Curve3PoolSwapAdapter__CoinMismatch.selector);
    new Curve3PoolSwapAdapter(output, input, pool, 0, 1);
  }

  function test_swapUsesExactAllowanceAndClearsIt() external {
    uint256 amountIn = 7 ether;
    uint256 amountOut = 6 ether;
    pool.setOutputAmount(amountOut);
    input.mint(address(this), amountIn);
    input.approve(address(adapter), amountIn);

    assertEq(adapter.swap(amountIn), amountOut);
    assertEq(pool.observedOwner(), address(adapter));
    assertEq(pool.observedAllowance(), amountIn);
    assertEq(input.allowance(address(adapter), address(pool)), 0);
    assertEq(input.balanceOf(address(pool)), amountIn);
    assertEq(output.balanceOf(address(this)), amountOut);
  }

  function test_swapUsesOutputBalanceDeltaAndPreservesDonation() external {
    uint256 donation = 10 ether;
    uint256 amountOut = 6 ether;
    output.mint(address(adapter), donation);
    input.mint(address(this), 7 ether);
    input.approve(address(adapter), 7 ether);
    pool.setOutputAmount(amountOut);

    assertEq(adapter.swap(7 ether), amountOut);
    assertEq(output.balanceOf(address(adapter)), donation);
    assertEq(output.balanceOf(address(this)), amountOut);
  }

  function test_swapDoesNotSpendDonatedInput() external {
    uint256 donation = 10 ether;
    uint256 amountIn = 7 ether;
    input.mint(address(adapter), donation);
    input.mint(address(this), amountIn);
    input.approve(address(adapter), amountIn);
    pool.setOutputAmount(6 ether);

    adapter.swap(amountIn);

    assertEq(input.balanceOf(address(adapter)), donation);
    assertEq(input.balanceOf(address(pool)), amountIn);
  }

  function test_swapRejectsPoolReentry() external {
    input.mint(address(this), 7 ether);
    input.approve(address(adapter), 7 ether);
    pool.setOutputAmount(6 ether);
    pool.setReentryTarget(adapter);

    adapter.swap(7 ether);

    assertTrue(pool.reentryRejected());
    assertEq(input.allowance(address(adapter), address(pool)), 0);
  }
}
