// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {stdError} from "forge-std/StdError.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Address} from "@oz/utils/Address.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";
import {Errors} from "@periphery/Errors.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {MultiStepExecutor} from "@periphery/MultiStepExecutor.sol";
import {RecoveryAuthLib} from "@periphery/RecoveryAuthLib.sol";
import {CoreAdapter} from "@periphery/adapters/CoreAdapter.sol";
import {MockCallTarget} from "@test/mocks/MockCallTarget.sol";
import {MultiStepExecutorTestBase} from "@test/periphery/MultiStepExecutorTestBase.sol";

contract MultiStepExecutorTest is MultiStepExecutorTestBase {
  uint256 internal constant PROVER_TIP = 100e18;
  uint256 internal constant EOA_KEY = 0xB0B;
  uint256 internal constant FIXED = 100e18;

  bytes internal constant CURVE_MIN_OUT_MISS = bytes("Exchange resulted in fewer coins than expected");

  address internal recoveryRecipient = makeAddr("recovery-recipient");
  uint256 internal deadline;

  function setUp() public override {
    super.setUp();
    deadline = block.timestamp + 1 days;
  }

  function test_PlainTransferPaysTheRestTheTipAndTheFee() external {
    _relay(_plainPayload(alice), AMOUNT);

    assertEq(dai.balanceOf(alice), NET);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    assertEq(dai.balanceOf(address(portal)), 0);
    _assertNothingSticks();
  }

  function test_TheProverTipStaysInThePortalAndTheTransfersGetTheRest() external {
    IOxidePortal.WithdrawArgs memory args =
      _withdrawArgs(AMOUNT, PROVER_TIP, _encode(_plainPayload(alice)), abi.encodePacked(relayer));

    vm.prank(relayer);
    portal.withdraw(args);

    assertEq(dai.balanceOf(alice), AMOUNT - PROVER_TIP - FEE - TIP);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(address(portal)), PROVER_TIP);
    _assertNothingSticks();
  }

  function test_DaiAtTheExecutorIsNotPaidOut() external {
    dai.mint(address(executor), 7e18);

    _relay(_plainPayload(alice), AMOUNT);

    assertEq(dai.balanceOf(alice), NET);
    assertEq(dai.balanceOf(address(executor)), 7e18);
  }

  function test_UsdcRoutePaysUsdcToTheReceiver() external {
    _relay(_usdcPayload(STABLE_MIN_OUT), AMOUNT);

    assertEq(usdc.balanceOf(alice), _usdcOut(NET));
    assertEq(threePool.lastDx(), NET);
    assertEq(threePool.lastMinDy(), STABLE_MIN_OUT);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    _assertNothingSticks();
  }

  function test_EthRoutePaysEthToTheReceiver() external {
    _relay(_ethPayload(WETH_MIN_OUT), AMOUNT);

    assertEq(alice.balance, _ethOut(NET));
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    _assertNothingSticks();
  }

  function test_GasTopUpRoutePaysGasEthAndRouteEthToTheReceiver() external {
    _relay(_gasTopUpPayload(GAS_DAI), AMOUNT);

    assertEq(alice.balance, (GAS_DAI * WETH_RATE) / 1e18 + _ethOut(NET - GAS_DAI));
    assertEq(threePool.lastDx(), NET - GAS_DAI);
    assertEq(dai.balanceOf(relayer), TIP);
    _assertNothingSticks();
  }

  function test_AFixedTransferAndAMaxTransferSplitTheRest() external {
    _relay(_transfersPayload(_transfers(FIXED, bob, MAX, alice)), AMOUNT);

    assertEq(dai.balanceOf(bob), FIXED);
    assertEq(dai.balanceOf(alice), NET - FIXED);
    _assertNothingSticks();
  }

  function test_AMaxTransferWithNothingLeftIsSkipped() external {
    _relay(_transfersPayload(_transfers(NET, bob, MAX, alice)), AMOUNT);

    assertEq(dai.balanceOf(bob), NET);
    assertEq(dai.balanceOf(alice), 0);
    _assertNothingSticks();
  }

  function test_AFixedLastTransferReverts() external {
    bytes memory revertData = abi.encodeWithSelector(Errors.MultiStepExecutor__LastTransferNotMax.selector);

    _assertRelayReverts(_transfersPayload(_transfers(NET, alice)), AMOUNT, revertData);
    _assertRelayReverts(_transfersPayload(_transfers(FIXED, bob, NET - FIXED, alice)), AMOUNT, revertData);
  }

  function test_AMaxTransferThatIsNotLastReverts() external {
    _assertRelayReverts(_transfersPayload(_transfers(MAX, alice, FIXED, bob)), AMOUNT, stdError.arithmeticError);
  }

  function test_AnEmptyTransferListReverts() external {
    _assertRelayReverts(
      _transfersPayload(new MultiStepExecutor.Transfer[](0)),
      AMOUNT,
      abi.encodeWithSelector(Errors.MultiStepExecutor__NoTransfers.selector)
    );
  }

  function test_AZeroTransferRecipientReverts() external {
    bytes memory revertData = abi.encodeWithSelector(Errors.MultiStepExecutor__ZeroTransferRecipient.selector);

    _assertRelayReverts(_transfersPayload(_transfers(MAX, address(0))), AMOUNT, revertData);
    _assertRelayReverts(_transfersPayload(_transfers(FIXED, address(0), MAX, alice)), AMOUNT, revertData);
  }

  function test_AFixedTransferAboveTheRestReverts() external {
    _assertRelayReverts(_transfersPayload(_transfers(NET + 1, bob, MAX, alice)), AMOUNT, stdError.arithmeticError);
  }

  function test_AnUndecodableUserPayloadRevertsAndTheWithdrawalStaysPending() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawArgs(AMOUNT, 0, hex"deadbeef", abi.encodePacked(relayer));

    _assertRelayReverts(args, "");
  }

  function test_StepsRunInOrderAfterTheTransfers() external {
    MockCallTarget second = new MockCallTarget();
    IERC20 asset = IERC20(address(dai));

    _relay(
      _stepsPayload(
        _steps(
          _recordStep(callTarget, 1, asset),
          _recordStep(second, 2, asset),
          _erc20TransferStep(curveAdapter, asset, MAX, alice),
          _recordStep(callTarget, 3, asset)
        )
      ),
      AMOUNT
    );

    assertEq(callTarget.recordCount(), 2);
    assertEq(second.recordCount(), 1);
    MockCallTarget.Record memory first = callTarget.recordAt(0);
    assertEq(first.id, 1);
    assertEq(first.caller, address(executor));
    assertEq(first.balance, NET);
    assertEq(second.recordAt(0).id, 2);
    assertEq(second.recordAt(0).caller, address(executor));
    assertEq(callTarget.recordAt(1).id, 3);
    assertEq(callTarget.recordAt(1).balance, NET);
  }

  function test_NoStepsIsAPlainWithdrawal() external {
    _relay(_payload(TIP, _commitment(), _transfers(MAX, alice), _noSteps()), AMOUNT);

    assertEq(dai.balanceOf(alice), NET);
  }

  function test_AFailingStepBubblesItsExactRevertData() external {
    _assertRelayReverts(
      _stepsPayload(_steps(_recordStep(callTarget, 1, IERC20(address(dai))), _revertStep(_customRevert()))),
      AMOUNT,
      _customRevert()
    );
    assertEq(callTarget.recordCount(), 0);
    assertEq(dai.balanceOf(relayer), 0);
  }

  function test_AStepToAnAddressWithoutCodeReverts() external {
    address noCode = makeAddr("no-code");

    _assertRelayReverts(
      _stepsPayload(_steps(MultiStepExecutor.Step({target: noCode, data: hex"12345678"}))),
      AMOUNT,
      abi.encodeWithSelector(Address.AddressEmptyCode.selector, noCode)
    );
  }

  function test_ACurveMinOutMissRevertsAndTheWithdrawalStaysPending() external {
    _assertRelayReverts(_usdcPayload(_usdcOut(NET) + 1), AMOUNT, CURVE_MIN_OUT_MISS);
    assertEq(usdc.balanceOf(alice), 0);
    assertEq(dai.balanceOf(relayer), 0);
  }

  function test_AUniswapMinOutMissRevertsAndTheWithdrawalStaysPending() external {
    _assertRelayReverts(_ethPayload(_ethOut(NET) + 1), AMOUNT, bytes("MockUniversalRouter: too little received"));
    assertEq(alice.balance, 0);
  }

  function test_ARouteOutputExactlyAtMinOutPays() external {
    _relay(_usdcPayload(_usdcOut(NET)), AMOUNT);

    assertEq(usdc.balanceOf(alice), _usdcOut(NET));
  }

  function test_TipLargerThanTheAmountAfterTheFeeReverts() external {
    _assertRelayReverts(_plainPayload(alice), FEE + TIP - 1, stdError.arithmeticError);
  }

  function test_TipEqualToTheAmountAfterTheFeePaysOnlyTheFeeAndTheTip() external {
    _relay(_plainPayload(alice), FEE + TIP);

    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    assertEq(dai.balanceOf(relayer), TIP);
    assertEq(dai.balanceOf(alice), 0);
    _assertNothingSticks();
  }

  function test_SelfRelayWithoutATipPaysEverythingAfterTheFee() external {
    MultiStepExecutor.UserPayload memory userPayload = _plainPayload(alice);
    userPayload.relayerTip = 0;
    IOxidePortal.WithdrawArgs memory args = _withdrawArgs(AMOUNT, 0, _encode(userPayload), abi.encodePacked(address(0)));

    vm.prank(alice);
    portal.withdraw(args);

    assertEq(dai.balanceOf(alice), AMOUNT - FEE);
    _assertNothingSticks();
  }

  function test_RelayerPayloadWithWrongLengthReverts() external {
    bytes[3] memory relayerPayloads = [bytes(""), abi.encode(relayer), bytes.concat(abi.encodePacked(relayer), hex"00")];
    for (uint256 i = 0; i < relayerPayloads.length; i++) {
      _assertRelayReverts(
        _withdrawArgs(AMOUNT, 0, _encode(_plainPayload(alice)), relayerPayloads[i]),
        abi.encodeWithSelector(Errors.MultiStepExecutor__InvalidRelayerPayload.selector)
      );
    }
  }

  function test_ExecuteRunsForEveryFlowAndChargesTheFeeOnlyOnAWithdrawal() external {
    MultiStepExecutor.UserPayload memory userPayload = _payload(
      TIP, _commitment(), _transfers(FIXED, bob, MAX, alice), _steps(_recordStep(callTarget, 9, IERC20(address(dai))))
    );
    uint256 flowCount = uint256(type(IExecutor.Flow).max) + 1;
    for (uint256 flow = 0; flow < flowCount; flow++) {
      dai.mint(address(executor), AMOUNT);
      vm.prank(address(portal));
      executor.execute(IExecutor.Flow(flow), AMOUNT, _encode(userPayload), abi.encodePacked(relayer));
    }

    assertEq(dai.balanceOf(bob), flowCount * FIXED);
    assertEq(dai.balanceOf(alice), (NET - FIXED) + (flowCount - 1) * (AMOUNT - TIP - FIXED));
    assertEq(dai.balanceOf(relayer), flowCount * TIP);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    assertEq(callTarget.recordCount(), flowCount);
    _assertNothingSticks();
  }

  function test_AStepCallingThePortalWithdrawRevertsOnTheReentrancyGuard() external {
    IOxidePortal.WithdrawArgs memory inner = _relayArgs(_plainPayload(bob), AMOUNT);
    IOxidePortal.WithdrawArgs memory outer = _relayArgs(
      _stepsPayload(
        _steps(MultiStepExecutor.Step({target: address(portal), data: abi.encodeCall(IOxidePortal.withdraw, (inner))}))
      ),
      AMOUNT
    );

    _assertRelayReverts(outer, abi.encodeWithSelector(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector));
    assertFalse(portal.$isWithdrawalSpent(inner.withdrawalId));
  }

  function test_AStepCallingRecoverRevertsOnTheReentrancyGuard() external {
    IOxidePortal.WithdrawArgs memory inner = _relayArgs(_plainPayload(bob), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(inner.withdrawalId, recoveryRecipient, deadline));
    bytes memory recoverData = abi.encodeCall(
      MultiStepExecutor.recover,
      (inner, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline)
    );
    IOxidePortal.WithdrawArgs memory outer =
      _relayArgs(_stepsPayload(_steps(MultiStepExecutor.Step({target: address(executor), data: recoverData}))), AMOUNT);

    _assertRelayReverts(outer, abi.encodeWithSelector(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector));
    assertFalse(portal.$isWithdrawalSpent(inner.withdrawalId));
    assertEq(dai.balanceOf(recoveryRecipient), 0);
  }

  function test_AStepCallingExecuteRevertsAsUnauthorized() external {
    bytes memory executeData = abi.encodeCall(
      IExecutor.execute, (IExecutor.Flow.Withdrawal, NET, _encode(_plainPayload(bob)), abi.encodePacked(relayer))
    );

    _assertRelayReverts(
      _stepsPayload(_steps(MultiStepExecutor.Step({target: address(executor), data: executeData}))),
      AMOUNT,
      abi.encodeWithSelector(Errors.FeeChargingExecutorBase__UnauthorizedCaller.selector)
    );
  }

  function test_LeftoversInAnAdapterCanBeTakenByAnyone() external {
    _relay(_transfersPayload(_transfers(MAX, address(curveAdapter))), AMOUNT);
    address thief = makeAddr("thief");

    vm.prank(thief);
    curveAdapter.erc20Transfer(IERC20(address(dai)), MAX, thief);

    assertEq(dai.balanceOf(thief), NET);
    assertEq(dai.balanceOf(address(curveAdapter)), 0);
  }

  function test_RecoverPaysTheDaiAfterTheFeeToTheRecipientWhenTheRouteCannotRun() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_usdcPayload(_usdcOut(NET) + 1), AMOUNT);
    _assertRelayReverts(args, CURVE_MIN_OUT_MISS);

    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));
    vm.expectEmit(true, true, true, true, address(executor));
    emit MultiStepExecutor.Recovered(args.withdrawalId, recoveryRecipient, AMOUNT - FEE);
    vm.prank(makeAddr("anyone"));
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline);

    assertEq(dai.balanceOf(recoveryRecipient), AMOUNT - FEE);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    assertEq(dai.balanceOf(relayer), 0);
    assertEq(usdc.balanceOf(alice), 0);
    assertTrue(portal.$isWithdrawalSpent(args.withdrawalId));
    _assertNothingSticks();
  }

  function test_RecoverSkipsTheTipTheTransfersAndTheSteps() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(
      _payload(
        TIP, _commitment(), _transfers(FIXED, bob, MAX, alice), _steps(_recordStep(callTarget, 1, IERC20(address(dai))))
      ),
      AMOUNT
    );

    _recover(args, recoveryRecipient, deadline);

    assertEq(dai.balanceOf(recoveryRecipient), AMOUNT - FEE);
    assertEq(dai.balanceOf(relayer), 0);
    assertEq(dai.balanceOf(bob), 0);
    assertEq(dai.balanceOf(alice), 0);
    assertEq(callTarget.recordCount(), 0);
    _assertNothingSticks();
  }

  function test_RecoverAcceptsAnEoaSignature() external {
    address eoa = vm.addr(EOA_KEY);
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_payloadRecoverableBy(eoa), AMOUNT);
    bytes memory signature = _signWithEoa(EOA_KEY, _recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    executor.recover(args, RECOVERY_SALT, eoa, signature, recoveryRecipient, deadline);

    assertEq(dai.balanceOf(recoveryRecipient), AMOUNT - FEE);
    _assertNothingSticks();
  }

  function test_RecoverPaysTheAmountLessTheProverTipAndTheFee() external {
    IOxidePortal.WithdrawArgs memory args =
      _withdrawArgs(AMOUNT, PROVER_TIP, _encode(_plainPayload(alice)), abi.encodePacked(relayer));
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectEmit(true, true, true, true, address(executor));
    emit MultiStepExecutor.Recovered(args.withdrawalId, recoveryRecipient, AMOUNT - PROVER_TIP - FEE);
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline);

    assertEq(dai.balanceOf(recoveryRecipient), AMOUNT - PROVER_TIP - FEE);
    assertEq(dai.balanceOf(address(portal)), PROVER_TIP);
    _assertNothingSticks();
  }

  function test_RecoverIgnoresTheRelayerPayload() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawArgs(AMOUNT, 0, _encode(_plainPayload(alice)), "");

    _recover(args, recoveryRecipient, deadline);

    assertEq(dai.balanceOf(recoveryRecipient), AMOUNT - FEE);
  }

  function test_RecoverPaysNothingWhenTheFeeTakesTheWholeAmount() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_plainPayload(alice), FEE - 1);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectEmit(true, true, true, true, address(executor));
    emit MultiStepExecutor.Recovered(args.withdrawalId, recoveryRecipient, 0);
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline);

    assertEq(dai.balanceOf(feeBeneficiary), FEE - 1);
    assertEq(dai.balanceOf(recoveryRecipient), 0);
    _assertNothingSticks();
  }

  function test_RecoverAcceptsTheDeadlineItself() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_plainPayload(alice), AMOUNT);
    vm.warp(deadline);

    _recover(args, recoveryRecipient, deadline);

    assertEq(dai.balanceOf(recoveryRecipient), AMOUNT - FEE);
  }

  function test_RecoverRevertsAfterTheDeadline() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_plainPayload(alice), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));
    vm.warp(deadline + 1);

    vm.expectRevert(abi.encodeWithSelector(RecoveryAuthLib.RecoveryAuthLib__RecoveryExpired.selector, deadline));
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline);
  }

  function test_RecoverRevertsForAZeroRecipient() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_plainPayload(alice), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, address(0), deadline));

    vm.expectRevert(Errors.MultiStepExecutor__ZeroRecoveryRecipient.selector);
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, address(0), deadline);
  }

  function test_RecoverRevertsWithAWrongSalt() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_plainPayload(alice), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectRevert(RecoveryAuthLib.RecoveryAuthLib__RecoveryCommitmentMismatch.selector);
    executor.recover(args, keccak256("wrong-salt"), address(recoveryAccount), signature, recoveryRecipient, deadline);
  }

  function test_RecoverRevertsWithAnotherAccount() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_plainPayload(alice), AMOUNT);
    address eoa = vm.addr(EOA_KEY);
    bytes memory signature = _signWithEoa(EOA_KEY, _recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectRevert(RecoveryAuthLib.RecoveryAuthLib__RecoveryCommitmentMismatch.selector);
    executor.recover(args, RECOVERY_SALT, eoa, signature, recoveryRecipient, deadline);
  }

  function test_RecoverRevertsWithASignatureOfAnotherKey() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_payloadRecoverableBy(vm.addr(EOA_KEY)), AMOUNT);
    bytes memory signature = _signWithEoa(EOA_KEY + 1, _recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectRevert(RecoveryAuthLib.RecoveryAuthLib__InvalidSignature.selector);
    executor.recover(args, RECOVERY_SALT, vm.addr(EOA_KEY), signature, recoveryRecipient, deadline);
  }

  function test_RecoverRevertsWithAPasskeySignatureForAnotherRecipient() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_plainPayload(alice), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectRevert(RecoveryAuthLib.RecoveryAuthLib__InvalidSignature.selector);
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, makeAddr("thief"), deadline);
  }

  function test_RecoverRevertsWithASignatureForAnotherWithdrawal() external {
    IOxidePortal.WithdrawArgs memory signed = _relayArgs(_plainPayload(alice), AMOUNT);
    IOxidePortal.WithdrawArgs memory other = _relayArgs(_plainPayload(alice), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(signed.withdrawalId, recoveryRecipient, deadline));

    vm.expectRevert(RecoveryAuthLib.RecoveryAuthLib__InvalidSignature.selector);
    executor.recover(other, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline);
  }

  function test_RecoverRevertsWithASignatureForAnotherDeadline() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_plainPayload(alice), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectRevert(RecoveryAuthLib.RecoveryAuthLib__InvalidSignature.selector);
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline + 1);
  }

  function test_RecoverRevertsWithASignatureForAnotherChain() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_payloadRecoverableBy(vm.addr(EOA_KEY)), AMOUNT);
    bytes memory signature = _signWithEoa(EOA_KEY, _recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));
    vm.chainId(block.chainid + 1);

    vm.expectRevert(RecoveryAuthLib.RecoveryAuthLib__InvalidSignature.selector);
    executor.recover(args, RECOVERY_SALT, vm.addr(EOA_KEY), signature, recoveryRecipient, deadline);
  }

  function test_RecoverRevertsForAWithdrawalToAnotherExecutor() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawArgsFor(
      portal, address(plainWithdrawalExecutor), AMOUNT, 0, _encode(_plainPayload(alice)), abi.encodePacked(relayer)
    );
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectRevert(Errors.MultiStepExecutor__NotThisExecutor.selector);
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline);
  }

  function test_RecoverRevertsForAnUndecodablePayload() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawArgs(AMOUNT, 0, hex"deadbeef", abi.encodePacked(relayer));
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectRevert(bytes(""));
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline);
  }

  function test_RecoverCannotFinalizeAWithdrawalTwice() external {
    IOxidePortal.WithdrawArgs memory args = _relayArgs(_plainPayload(alice), AMOUNT);
    _recover(args, recoveryRecipient, deadline);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectRevert(CoreErrors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline);
  }

  function test_RecoverCannotFinalizeARelayedWithdrawal() external {
    IOxidePortal.WithdrawArgs memory args = _relay(_plainPayload(alice), AMOUNT);
    bytes memory signature = _signWithPasskey(_recoveryDigest(args.withdrawalId, recoveryRecipient, deadline));

    vm.expectRevert(CoreErrors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    executor.recover(args, RECOVERY_SALT, address(recoveryAccount), signature, recoveryRecipient, deadline);
  }

  function test_ARelayAfterARecoverInTheSameTransactionRunsTheRoute() external {
    _recover(_relayArgs(_usdcPayload(STABLE_MIN_OUT), AMOUNT), recoveryRecipient, deadline);

    _relay(_usdcPayload(STABLE_MIN_OUT), AMOUNT);

    assertEq(dai.balanceOf(recoveryRecipient), AMOUNT - FEE);
    assertEq(threePool.lastDx(), NET);
    assertEq(usdc.balanceOf(alice), _usdcOut(NET));
    assertEq(dai.balanceOf(relayer), TIP);
    _assertNothingSticks();
  }

  function _payloadRecoverableBy(address _account)
    internal
    view
    returns (MultiStepExecutor.UserPayload memory userPayload)
  {
    userPayload = _plainPayload(alice);
    userPayload.recoveryCommitment = RecoveryCommitmentLib.deriveRecoveryCommitment(RECOVERY_SALT, _account);
  }

  function _recover(IOxidePortal.WithdrawArgs memory _withdrawal, address _recipient, uint256 _deadline) internal {
    bytes memory signature = _signWithPasskey(_recoveryDigest(_withdrawal.withdrawalId, _recipient, _deadline));
    executor.recover(_withdrawal, RECOVERY_SALT, address(recoveryAccount), signature, _recipient, _deadline);
  }

  function _recordStep(MockCallTarget _callTarget, uint256 _id, IERC20 _token)
    internal
    pure
    returns (MultiStepExecutor.Step memory)
  {
    return MultiStepExecutor.Step({
      target: address(_callTarget), data: abi.encodeCall(MockCallTarget.record, (_id, _token))
    });
  }

  function _customRevert() internal pure returns (bytes memory) {
    return abi.encodeWithSignature("Boom(uint256,string)", 7, "adapter failed");
  }

  function _revertStep(bytes memory _revertData) internal view returns (MultiStepExecutor.Step memory) {
    return MultiStepExecutor.Step({
      target: address(callTarget), data: abi.encodeCall(MockCallTarget.revertWith, (_revertData))
    });
  }
}
