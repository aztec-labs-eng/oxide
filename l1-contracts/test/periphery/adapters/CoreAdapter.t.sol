// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {IERC20Errors} from "@oz/interfaces/draft-IERC6093.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Errors as OzErrors} from "@oz/utils/Errors.sol";
import {Errors} from "@periphery/Errors.sol";
import {NonPayableRecipient} from "@test/periphery/EscrowRecoveryTestBase.sol";
import {CoreAdapterHarness} from "@test/periphery/adapters/CoreAdapterHarness.sol";

contract CoreAdapterTest is Test {
  uint256 internal constant MAX = type(uint256).max;
  uint256 internal constant BALANCE = 100e18;

  TestERC20 internal token;
  CoreAdapterHarness internal adapter;
  address internal recipient = makeAddr("recipient");

  function setUp() external {
    token = new TestERC20("Token", "TKN", address(this));
    adapter = new CoreAdapterHarness();
  }

  function test_Erc20TransferOfMaxMovesTheWholeBalance() external {
    token.mint(address(adapter), BALANCE);

    adapter.erc20Transfer(_token(), MAX, recipient);

    assertEq(token.balanceOf(recipient), BALANCE);
    assertEq(token.balanceOf(address(adapter)), 0);
  }

  function test_Erc20TransferOfAFixedAmountLeavesTheRest() external {
    token.mint(address(adapter), BALANCE);

    adapter.erc20Transfer(_token(), 40e18, recipient);

    assertEq(token.balanceOf(recipient), 40e18);
    assertEq(token.balanceOf(address(adapter)), BALANCE - 40e18);
  }

  function test_Erc20TransferAboveTheBalanceReverts() external {
    token.mint(address(adapter), BALANCE);

    vm.expectRevert(
      abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, address(adapter), BALANCE, BALANCE + 1)
    );
    adapter.erc20Transfer(_token(), BALANCE + 1, recipient);
  }

  function test_Erc20TransferToAZeroRecipientReverts() external {
    token.mint(address(adapter), BALANCE);

    vm.expectRevert(Errors.CoreAdapter__ZeroRecipient.selector);
    adapter.erc20Transfer(_token(), MAX, address(0));
  }

  function test_NativeTransferOfMaxMovesTheWholeBalance() external {
    vm.deal(address(adapter), 2 ether);

    adapter.nativeTransfer(MAX, recipient);

    assertEq(recipient.balance, 2 ether);
    assertEq(address(adapter).balance, 0);
  }

  function test_NativeTransferOfAFixedAmountLeavesTheRest() external {
    vm.deal(address(adapter), 2 ether);

    adapter.nativeTransfer(0.5 ether, recipient);

    assertEq(recipient.balance, 0.5 ether);
    assertEq(address(adapter).balance, 1.5 ether);
  }

  function test_NativeTransferAboveTheBalanceReverts() external {
    vm.deal(address(adapter), 1 ether);

    vm.expectRevert(abi.encodeWithSelector(OzErrors.InsufficientBalance.selector, 1 ether, 2 ether));
    adapter.nativeTransfer(2 ether, recipient);
  }

  function test_NativeTransferToAZeroRecipientReverts() external {
    vm.deal(address(adapter), 1 ether);

    vm.expectRevert(Errors.CoreAdapter__ZeroRecipient.selector);
    adapter.nativeTransfer(MAX, address(0));
  }

  function test_NativeTransferToARecipientThatRejectsEthReverts() external {
    vm.deal(address(adapter), 1 ether);
    address rejecting = address(new NonPayableRecipient());

    vm.expectRevert(OzErrors.FailedCall.selector);
    adapter.nativeTransfer(MAX, rejecting);
  }

  function test_ReceiveAcceptsEthFromAnySender() external {
    address[2] memory senders = [makeAddr("first-sender"), makeAddr("second-sender")];
    for (uint256 i = 0; i < senders.length; i++) {
      vm.deal(senders[i], 1 ether);
      vm.prank(senders[i]);
      (bool success,) = address(adapter).call{value: 1 ether}("");
      assertTrue(success);
    }

    assertEq(address(adapter).balance, 2 ether);
  }

  function _token() internal view returns (IERC20) {
    return IERC20(address(token));
  }
}
