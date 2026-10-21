// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {Errors} from "@periphery/Errors.sol";
import {CurveAdapter} from "@periphery/adapters/CurveAdapter.sol";
import {MockCurve3Pool} from "@test/mocks/MockCurve3Pool.sol";
import {MockPartialCurve3Pool} from "@test/mocks/MockPartialCurve3Pool.sol";
import {MockUsdt} from "@test/mocks/MockUsdt.sol";

contract CurveAdapterTest is Test {
  uint256 internal constant MAX = type(uint256).max;
  uint256 internal constant AMOUNT_IN = 1000e18;
  uint256 internal constant USDC_RATE = 99e16;
  uint256 internal constant USDT_RATE = 98e16;
  uint256 internal constant DAI_RATE = 1e18;

  TestERC20 internal dai;
  TestERC20 internal usdc;
  MockUsdt internal usdt;
  MockCurve3Pool internal pool;
  CurveAdapter internal adapter;
  address internal recipient = makeAddr("recipient");

  function setUp() external {
    dai = new TestERC20("DAI", "DAI", address(this));
    usdc = new TestERC20("USDC", "USDC", address(this));
    usdt = new MockUsdt();
    pool = new MockCurve3Pool();
    pool.setCoins(address(dai), address(usdc), address(usdt));
    pool.setRate(address(usdc), USDC_RATE);
    pool.setRate(address(usdt), USDT_RATE);
    pool.setRate(address(dai), DAI_RATE);
    dai.mint(address(pool), 1_000_000e18);
    usdc.mint(address(pool), 1_000_000e18);
    usdt.mint(address(pool), 1_000_000e18);
    adapter = new CurveAdapter();
  }

  function test_MaxSwapsTheWholeBalance() external {
    dai.mint(address(adapter), AMOUNT_IN);

    adapter.curveExchange(pool, 0, 1, MAX, 0, recipient);

    assertEq(pool.lastDx(), AMOUNT_IN);
    assertEq(pool.lastI(), 0);
    assertEq(pool.lastJ(), 1);
    assertEq(usdc.balanceOf(recipient), (AMOUNT_IN * USDC_RATE) / 1e18);
    assertEq(dai.balanceOf(address(adapter)), 0);
  }

  function test_AFixedAmountLeavesTheRestInTheAdapter() external {
    dai.mint(address(adapter), AMOUNT_IN);

    adapter.curveExchange(pool, 0, 1, 400e18, 0, recipient);

    assertEq(pool.lastDx(), 400e18);
    assertEq(dai.balanceOf(address(adapter)), AMOUNT_IN - 400e18);
  }

  function test_TheMinOutIsPassedToThePool() external {
    dai.mint(address(adapter), AMOUNT_IN);
    uint256 expectedOut = (AMOUNT_IN * USDC_RATE) / 1e18;

    adapter.curveExchange(pool, 0, 1, MAX, expectedOut, recipient);

    assertEq(pool.lastMinDy(), expectedOut);
    assertEq(usdc.balanceOf(recipient), expectedOut);
  }

  function test_AMinOutMissReverts() external {
    dai.mint(address(adapter), AMOUNT_IN);
    uint256 expectedOut = (AMOUNT_IN * USDC_RATE) / 1e18;

    vm.expectRevert(bytes("Exchange resulted in fewer coins than expected"));
    adapter.curveExchange(pool, 0, 1, MAX, expectedOut + 1, recipient);
  }

  function test_TheRecipientGetsTheWholeTokenOutBalance() external {
    usdc.mint(address(adapter), 55e18);
    dai.mint(address(adapter), AMOUNT_IN);

    adapter.curveExchange(pool, 0, 1, MAX, 0, recipient);

    assertEq(usdc.balanceOf(recipient), 55e18 + (AMOUNT_IN * USDC_RATE) / 1e18);
    assertEq(usdc.balanceOf(address(adapter)), 0);
  }

  function test_TheRecipientCanBeTheAdapterItself() external {
    dai.mint(address(adapter), AMOUNT_IN);

    adapter.curveExchange(pool, 0, 1, MAX, 0, address(adapter));

    assertEq(usdc.balanceOf(address(adapter)), (AMOUNT_IN * USDC_RATE) / 1e18);
  }

  function test_AUsdtStyleTokenOutIsPaid() external {
    dai.mint(address(adapter), AMOUNT_IN);

    adapter.curveExchange(pool, 0, 2, MAX, 0, recipient);

    assertEq(usdt.balanceOf(recipient), (AMOUNT_IN * USDT_RATE) / 1e18);
  }

  function test_AUsdtStyleTokenInCanBeSwappedTwice() external {
    usdt.mint(address(adapter), 2 * AMOUNT_IN);

    adapter.curveExchange(pool, 2, 0, AMOUNT_IN, 0, recipient);
    adapter.curveExchange(pool, 2, 0, MAX, 0, recipient);

    assertEq(usdt.balanceOf(address(adapter)), 0);
    assertEq(dai.balanceOf(recipient), 2 * AMOUNT_IN);
  }

  function test_AUsdtStyleTokenInCanBeSwappedAgainAfterThePoolPullsLessThanApproved() external {
    MockPartialCurve3Pool partialPool = new MockPartialCurve3Pool();
    partialPool.setCoins(address(dai), address(usdc), address(usdt));
    dai.mint(address(partialPool), 1_000_000e18);
    usdt.mint(address(adapter), 2 * AMOUNT_IN);

    adapter.curveExchange(ICurve3Pool(address(partialPool)), 2, 0, AMOUNT_IN, 0, recipient);
    adapter.curveExchange(ICurve3Pool(address(partialPool)), 2, 0, AMOUNT_IN, 0, recipient);

    assertEq(dai.balanceOf(recipient), AMOUNT_IN);
  }

  function test_AZeroRecipientReverts() external {
    dai.mint(address(adapter), AMOUNT_IN);

    vm.expectRevert(Errors.CoreAdapter__ZeroRecipient.selector);
    adapter.curveExchange(pool, 0, 1, MAX, 0, address(0));
  }
}
