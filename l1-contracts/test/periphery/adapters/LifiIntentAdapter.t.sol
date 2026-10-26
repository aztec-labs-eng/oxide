// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Errors} from "@periphery/Errors.sol";
import {LifiIntentAdapter} from "@periphery/adapters/LifiIntentAdapter.sol";
import {ILifiInputSettlerEscrow, MandateOutput, StandardOrder} from "@periphery/interfaces/ILifiInputSettlerEscrow.sol";

contract LifiIntentAdapterTest is Test {
  uint256 internal constant MAX = type(uint256).max;
  uint256 internal constant AMOUNT = 10 ether;
  uint256 internal constant FIXED_AMOUNT = 4 ether;
  uint256 internal constant NOW = 1_700_000_000;
  uint256 internal constant DESTINATION_CHAIN_ID = 8453;
  uint256 internal constant MIN_OUTPUT = 9e6;
  uint256 internal constant NONCE = 7;
  uint32 internal constant FILL_WINDOW = 1 hours;
  uint32 internal constant EXPIRY_WINDOW = 1 days;
  bytes32 internal constant OUTPUT_ORACLE = keccak256("outputOracle");
  bytes32 internal constant OUTPUT_SETTLER = keccak256("outputSettler");
  bytes32 internal constant OUTPUT_TOKEN = keccak256("outputToken");
  bytes32 internal constant RECIPIENT = keccak256("recipient");
  bytes internal constant CALLBACK_DATA = "callbackData";
  bytes internal constant CONTEXT = "context";

  TestERC20 internal token;
  ILifiInputSettlerEscrow internal settler = ILifiInputSettlerEscrow(makeAddr("settler"));
  LifiIntentAdapter internal adapter;
  address internal inputOracle = makeAddr("inputOracle");
  address internal refundRecipient = makeAddr("refundRecipient");

  function setUp() external {
    vm.warp(NOW);
    token = new TestERC20("Test", "TST", address(this));
    adapter = new LifiIntentAdapter(settler, inputOracle);
    token.mint(address(adapter), AMOUNT);
    vm.mockCall(address(settler), abi.encodeWithSelector(ILifiInputSettlerEscrow.open.selector), "");
  }

  function test_MaxOpensAnOrderForTheWholeBalance() external {
    vm.expectCall(address(settler), abi.encodeCall(ILifiInputSettlerEscrow.open, (_expectedOrder(AMOUNT, ""))));

    adapter.lifiOpen(_open(MAX, refundRecipient, RECIPIENT));

    assertEq(token.allowance(address(adapter), address(settler)), AMOUNT);
  }

  function test_AFixedAmountOpensAnOrderForOnlyThatAmount() external {
    vm.expectCall(address(settler), abi.encodeCall(ILifiInputSettlerEscrow.open, (_expectedOrder(FIXED_AMOUNT, ""))));

    adapter.lifiOpen(_open(FIXED_AMOUNT, refundRecipient, RECIPIENT));

    assertEq(token.allowance(address(adapter), address(settler)), FIXED_AMOUNT);
  }

  function test_TheFillHookPutsTheCallbackDataInTheOutput() external {
    vm.expectCall(
      address(settler), abi.encodeCall(ILifiInputSettlerEscrow.open, (_expectedOrder(AMOUNT, CALLBACK_DATA)))
    );

    adapter.lifiOpenWithHook(_openWithHook(MAX, CALLBACK_DATA));

    assertEq(token.allowance(address(adapter), address(settler)), AMOUNT);
  }

  function test_AZeroRecipientReverts() external {
    vm.expectRevert(Errors.CoreAdapter__ZeroRecipient.selector);
    adapter.lifiOpen(_open(MAX, address(0), RECIPIENT));

    vm.expectRevert(Errors.CoreAdapter__ZeroRecipient.selector);
    adapter.lifiOpen(_open(MAX, refundRecipient, bytes32(0)));
  }

  function _open(uint256 _amount, address _refundRecipient, bytes32 _recipient)
    internal
    view
    returns (LifiIntentAdapter.Open memory)
  {
    return LifiIntentAdapter.Open({
      token: token,
      amount: _amount,
      destinationChainId: DESTINATION_CHAIN_ID,
      outputOracle: OUTPUT_ORACLE,
      outputSettler: OUTPUT_SETTLER,
      outputToken: OUTPUT_TOKEN,
      recipient: _recipient,
      minOutput: MIN_OUTPUT,
      refundRecipient: _refundRecipient,
      nonce: NONCE,
      fillWindow: FILL_WINDOW,
      expiryWindow: EXPIRY_WINDOW,
      context: CONTEXT
    });
  }

  function _openWithHook(uint256 _amount, bytes memory _callbackData)
    internal
    view
    returns (LifiIntentAdapter.OpenWithHook memory)
  {
    return LifiIntentAdapter.OpenWithHook({
      token: token,
      amount: _amount,
      destinationChainId: DESTINATION_CHAIN_ID,
      outputOracle: OUTPUT_ORACLE,
      outputSettler: OUTPUT_SETTLER,
      outputToken: OUTPUT_TOKEN,
      recipient: RECIPIENT,
      minOutput: MIN_OUTPUT,
      refundRecipient: refundRecipient,
      nonce: NONCE,
      fillWindow: FILL_WINDOW,
      expiryWindow: EXPIRY_WINDOW,
      context: CONTEXT,
      callbackData: _callbackData
    });
  }

  function _expectedOrder(uint256 _amount, bytes memory _callbackData) internal view returns (StandardOrder memory) {
    uint256[2][] memory inputs = new uint256[2][](1);
    inputs[0] = [uint256(uint160(address(token))), _amount];
    MandateOutput[] memory outputs = new MandateOutput[](1);
    outputs[0] = MandateOutput({
      oracle: OUTPUT_ORACLE,
      settler: OUTPUT_SETTLER,
      chainId: DESTINATION_CHAIN_ID,
      token: OUTPUT_TOKEN,
      amount: MIN_OUTPUT,
      recipient: RECIPIENT,
      callbackData: _callbackData,
      context: CONTEXT
    });
    return StandardOrder({
      user: refundRecipient,
      nonce: NONCE,
      originChainId: block.chainid,
      expires: uint32(NOW) + EXPIRY_WINDOW,
      fillDeadline: uint32(NOW) + FILL_WINDOW,
      inputOracle: inputOracle,
      inputs: inputs,
      outputs: outputs
    });
  }
}
