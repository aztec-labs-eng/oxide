// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {Errors} from "@periphery/Errors.sol";
import {MockOperation} from "../mocks/MockOperation.sol";

contract OperationExecutorTest is Test {
  uint256 internal constant REWARD = 1000;
  address internal constant RELAYER = address(0xbeef);

  TestERC20 internal token;
  OperationExecutor internal executor;
  MockOperation internal operation;

  function setUp() public {
    token = new TestERC20("Test", "TST", address(this));
    executor = new OperationExecutor();
    operation = new MockOperation(IERC20(address(token)), REWARD);
    token.mint(address(operation), REWARD);
  }

  function _executeCall(uint256 minPayout) internal returns (uint256) {
    return
      executor.execute(address(operation), abi.encodeCall(MockOperation.run, ()), IERC20(address(token)), minPayout);
  }

  function test_executePaysFullBalanceToCaller() public {
    vm.prank(RELAYER);
    uint256 payout = _executeCall(REWARD);

    assertEq(payout, REWARD);
    assertEq(token.balanceOf(RELAYER), REWARD);
    assertEq(token.balanceOf(address(executor)), 0);
    assertTrue(operation.executed());
  }

  function test_executeSweepsPreexistingBalance() public {
    token.mint(address(executor), 5);

    vm.prank(RELAYER);
    uint256 payout = _executeCall(REWARD + 5);

    assertEq(payout, REWARD + 5);
    assertEq(token.balanceOf(RELAYER), REWARD + 5);
  }

  function test_executeRevertsOnPayoutBelowMinimum() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.OperationExecutor__InsufficientPayout.selector, REWARD, REWARD + 1));
    vm.prank(RELAYER);
    _executeCall(REWARD + 1);
  }

  function test_executeRunAndPaySplitsRewardWithRecipient() public {
    address recipient = address(0xcafe);

    vm.prank(RELAYER);
    uint256 payout = executor.execute(
      address(operation), abi.encodeCall(MockOperation.runAndPay, (recipient)), IERC20(address(token)), REWARD / 2
    );

    assertEq(payout, REWARD / 2);
    assertEq(token.balanceOf(RELAYER), REWARD / 2);
    assertEq(token.balanceOf(recipient), REWARD / 2);
    assertTrue(operation.executed());
  }

  function test_executeRevertsWhenOperationReverts() public {
    vm.prank(RELAYER);
    _executeCall(REWARD);

    vm.expectRevert("already executed");
    vm.prank(RELAYER);
    _executeCall(0);
  }
}
