// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {IWETH9} from "@uniswap/v4-periphery/src/interfaces/external/IWETH9.sol";
import {Errors as OzErrors} from "@oz/utils/Errors.sol";
import {Errors} from "@periphery/Errors.sol";
import {WethAdapter} from "@periphery/adapters/WethAdapter.sol";
import {NonPayableRecipient} from "@test/periphery/EscrowRecoveryTestBase.sol";
import {MockWETH9} from "@test/mocks/MockWETH9.sol";

contract WethAdapterTest is Test {
  uint256 internal constant MAX = type(uint256).max;
  uint256 internal constant AMOUNT = 3 ether;

  MockWETH9 internal weth;
  WethAdapter internal adapter;
  address internal recipient = makeAddr("recipient");

  function setUp() external {
    weth = new MockWETH9();
    adapter = new WethAdapter(IWETH9(address(weth)));
    vm.deal(address(this), 100 ether);
  }

  function test_WrapOfMaxSendsTheWholeEthBalanceAsWeth() external {
    vm.deal(address(adapter), AMOUNT);

    adapter.wrapEth(MAX, recipient);

    assertEq(weth.balanceOf(recipient), AMOUNT);
    assertEq(address(adapter).balance, 0);
    assertEq(weth.balanceOf(address(adapter)), 0);
  }

  function test_WrapOfAFixedAmountLeavesTheRest() external {
    vm.deal(address(adapter), AMOUNT);

    adapter.wrapEth(1 ether, recipient);

    assertEq(weth.balanceOf(recipient), 1 ether);
    assertEq(address(adapter).balance, AMOUNT - 1 ether);
  }

  function test_WrapDoesNotSendWethTheAdapterAlreadyHeld() external {
    _fundAdapter(AMOUNT);
    vm.deal(address(adapter), 1 ether);

    adapter.wrapEth(MAX, recipient);

    assertEq(weth.balanceOf(recipient), 1 ether);
    assertEq(weth.balanceOf(address(adapter)), AMOUNT);
  }

  function test_WrapToAZeroRecipientReverts() external {
    vm.deal(address(adapter), AMOUNT);

    vm.expectRevert(Errors.CoreAdapter__ZeroRecipient.selector);
    adapter.wrapEth(MAX, address(0));
  }

  function test_UnwrapOfMaxSendsTheWholeBalanceAsEth() external {
    _fundAdapter(AMOUNT);

    adapter.unwrapWeth(MAX, recipient);

    assertEq(recipient.balance, AMOUNT);
    assertEq(weth.balanceOf(address(adapter)), 0);
    assertEq(address(adapter).balance, 0);
  }

  function test_UnwrapOfAFixedAmountLeavesTheRest() external {
    _fundAdapter(AMOUNT);

    adapter.unwrapWeth(1 ether, recipient);

    assertEq(recipient.balance, 1 ether);
    assertEq(weth.balanceOf(address(adapter)), AMOUNT - 1 ether);
  }

  function test_UnwrapDoesNotSendEthTheAdapterAlreadyHeld() external {
    _fundAdapter(AMOUNT);
    vm.deal(address(adapter), 0.25 ether);

    adapter.unwrapWeth(MAX, recipient);

    assertEq(recipient.balance, AMOUNT);
    assertEq(address(adapter).balance, 0.25 ether);
  }

  function test_UnwrapToARecipientThatRejectsEthReverts() external {
    _fundAdapter(AMOUNT);
    address rejecting = address(new NonPayableRecipient());

    vm.expectRevert(OzErrors.FailedCall.selector);
    adapter.unwrapWeth(MAX, rejecting);
  }

  function test_UnwrapToAZeroRecipientReverts() external {
    _fundAdapter(AMOUNT);

    vm.expectRevert(Errors.CoreAdapter__ZeroRecipient.selector);
    adapter.unwrapWeth(MAX, address(0));
  }

  function test_UnwrapToTheAdapterItselfKeepsTheEthForANativeTransfer() external {
    _fundAdapter(AMOUNT);

    adapter.unwrapWeth(MAX, address(adapter));
    assertEq(address(adapter).balance, AMOUNT);

    adapter.nativeTransfer(MAX, recipient);
    assertEq(recipient.balance, AMOUNT);
  }

  function _fundAdapter(uint256 _amount) internal {
    weth.deposit{value: _amount}();
    weth.transfer(address(adapter), _amount);
  }
}
