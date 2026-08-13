// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {Caps} from "@core/Caps.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Decoder} from "@core/lib/Decoder.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";

contract OxidePortalWithdrawTest is OxidePortalBase {
  function test_GivenPortalIsUninitialized_WhenWithdrawIsCalled() external {
    // it should revert
    bytes32[] memory path = new bytes32[](0);

    vm.expectRevert(Errors.OxidePortal__Uninitialized.selector);
    portal.withdraw(
      IOxidePortal.WithdrawArgs({
        content: IOxidePortal.WithdrawContent({
          recipient: USER, amount: 1 ether, processorTip: 0, proverTip: 0, randomness: 0
        }),
        epochNumber: 0,
        numCheckpointsInEpoch: 1,
        leafIndex: 0,
        path: path,
        checkpointNumber: 0,
        withdrawalId: bytes32(0),
        teeSignature: ""
      })
    );
  }

  function test_GivenValidWithdrawal_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-happy")
  {
    // it should consume the outbox message
    // it should release escrowed tokens
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertEq(underlying.balanceOf(address(portal)), 0);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));

    assertEq(outbox.callCount(), 1);
    (
      bytes32 senderActor,
      uint256 senderVersion,
      address recipientActor,
      uint256 recipientChainId,
      bytes32 content,
      uint256 epoch,
      uint256 numCheckpointsInEpoch,
      uint256 calledLeafIndex,
      uint256 pathLength
    ) = outbox.calls(0);
    assertEq(senderActor, L2_PORTAL);
    assertEq(senderVersion, ROLLUP_VERSION);
    assertEq(recipientActor, address(portal));
    assertEq(recipientChainId, block.chainid);
    assertEq(content, _contentHash(p));
    assertEq(epoch, p.epochNumber);
    assertEq(numCheckpointsInEpoch, 1);
    assertEq(calledLeafIndex, p.leafIndex);
    assertEq(pathLength, path.length);
  }

  function test_GivenWithdrawalDigestIsAlreadySpent_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-replay")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _withdraw(p, path, sig);

    vm.expectRevert(Errors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    _withdraw(p, path, sig);
  }

  function test_GivenSignerIsUnregistered_WhenWithdrawIsCalled() external givenPortalIsInitialized {
    // it should revert
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-unreg");
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(unregisteredPk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    _withdraw(p, path, sig);
  }

  function test_GivenRecipientWasTampered_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-tamper-recipient")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    portal.withdraw(
      IOxidePortal.WithdrawArgs({
        content: IOxidePortal.WithdrawContent({
          recipient: address(0xBEEF),
          amount: p.amount,
          processorTip: p.processorTip,
          proverTip: p.proverTip,
          randomness: p.randomness
        }),
        epochNumber: p.epochNumber,
        numCheckpointsInEpoch: 1,
        leafIndex: p.leafIndex,
        path: path,
        checkpointNumber: p.checkpointNumber,
        withdrawalId: p.withdrawalId,
        teeSignature: sig
      })
    );
  }

  function test_GivenAmountWasTampered_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-tamper-amount")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    portal.withdraw(
      IOxidePortal.WithdrawArgs({
        content: IOxidePortal.WithdrawContent({
          recipient: p.recipient,
          amount: p.amount + 1,
          processorTip: p.processorTip,
          proverTip: p.proverTip,
          randomness: p.randomness
        }),
        epochNumber: p.epochNumber,
        numCheckpointsInEpoch: 1,
        leafIndex: p.leafIndex,
        path: path,
        checkpointNumber: p.checkpointNumber,
        withdrawalId: p.withdrawalId,
        teeSignature: sig
      })
    );
  }

  function test_GivenAmountExceedsTxLimit_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-over-cap")
  {
    // it should revert before consuming the outbox so no L1 release exceeds the per-tx cap
    WithdrawParams memory p = _defaultWithdrawParams();
    p.amount = OxideConstants.TX_AMOUNT_CAP + 1;
    bytes32[] memory path = _dummyPath();
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    _withdraw(p, path, sig);
  }

  function test_GivenWithdrawalDigestWasTampered_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-tamper-digest")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    portal.withdraw(
      IOxidePortal.WithdrawArgs({
        content: IOxidePortal.WithdrawContent({
          recipient: p.recipient,
          amount: p.amount,
          processorTip: p.processorTip,
          proverTip: p.proverTip,
          randomness: p.randomness
        }),
        epochNumber: p.epochNumber,
        numCheckpointsInEpoch: 1,
        leafIndex: p.leafIndex,
        path: path,
        checkpointNumber: p.checkpointNumber,
        withdrawalId: bytes32(uint256(0xFEEDFACE)),
        teeSignature: sig
      })
    );
  }

  function test_GivenCheckpointNumberWasTampered_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-tamper-anchor")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    uint256 tamperedCheckpointNumber = p.checkpointNumber + 1;
    rollup.setArchive(tamperedCheckpointNumber, bytes32(uint256(0xDECAFBAD)));
    rollup.setProvenCheckpointNumber(tamperedCheckpointNumber);

    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    _withdrawWithCheckpoint(p, path, tamperedCheckpointNumber, sig);
  }

  function test_GivenCheckpointIsUnknown_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unknown-checkpoint")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__UnknownCheckpoint.selector);
    _withdrawWithCheckpoint(p, path, p.checkpointNumber + 100, sig);
  }

  function test_GivenCheckpointIsUnproven_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unproven-checkpoint")
  {
    // it should revert: the anchor is on the pending chain but above the proven tip, so it could still be pruned
    WithdrawParams memory p = _defaultWithdrawParams();
    uint256 unprovenCheckpointNumber = rollup.getProvenCheckpointNumber() + 1;
    rollup.setArchive(unprovenCheckpointNumber, p.archiveRoot);

    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__UnprovenCheckpoint.selector);
    _withdrawWithCheckpoint(p, path, unprovenCheckpointNumber, sig);
  }

  function test_GivenOutboxReverts_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-outbox-revert")
  {
    // it should bubble the outbox revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));
    bytes memory customErr = abi.encodeWithSignature("OutboxReverted()");
    outbox.primeRevert(customErr);

    vm.expectRevert(customErr);
    _withdraw(p, path, sig);
  }

  function test_GivenPortalIsFrozenAndEpochAfterFreeze_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenPortalIsFrozen
  {
    // it should revert: epochs past the freeze epoch are not trusted after freeze
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();

    vm.expectRevert(Errors.OxidePortal__EpochPastFreeze.selector);
    _withdraw(p, path, "");
  }

  function test_GivenPortalIsFrozenAndEpochBeforeFreeze_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-frozen-earlier-epoch")
  {
    // it should release escrowed tokens: pre-freeze epochs stay claimable through the normal outbox
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 1;
    _setCheckpoint(2);
    _freezeAsOwner();

    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));
    assertEq(outbox.callCount(), 1);
    (,,,,, uint256 epoch,,,) = outbox.calls(0);
    assertEq(epoch, p.epochNumber);
  }

  function test_GivenDirectCallerSubmitsProcessorTip_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-direct-processor-tip")
  {
    // it should reject the direct call so tipped withdrawals must go through the Pool
    WithdrawParams memory p = _defaultWithdrawParams();
    p.processorTip = 1 ether;
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__DirectCallTipped.selector);
    _withdraw(p, path, sig);
  }

  function test_GivenDirectCallerSubmitsProverTip_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-direct-prover-tip")
  {
    // it should accept the direct call and leave the prover tip in escrow for eligible provers
    // to claim through the Pool
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 2 ether;
    uint256 expectedRecipientAmount = p.amount - p.proverTip;
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, expectedRecipientAmount);

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + expectedRecipientAmount);
    assertEq(underlying.balanceOf(address(portal)), p.proverTip);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));
  }

  function test_GivenPoolCallsWithdrawDirectly_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-direct-bypass")
  {
    // it should reject the call so the Pool can only finalize withdrawals via `processWithdrawal`
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__PoolMustUseDispatch.selector);
    vm.prank(address(pool));
    _withdraw(p, path, sig);
  }

  function test_GivenPoolCallsRelease_WhenReleaseIsCalled() external givenPortalIsInitialized {
    // it should transfer underlying out of escrow and emit TipReleased
    address payee = address(0xBEEF);
    uint256 amount = 7 ether;
    underlying.mint(address(portal), amount);

    vm.expectEmit(true, true, true, true, address(portal));
    emit TipReleased(payee, amount);

    vm.prank(address(pool));
    portal.release(amount, payee);

    assertEq(underlying.balanceOf(payee), amount);
    assertEq(underlying.balanceOf(address(portal)), 0);
  }

  function test_GivenZeroTarget_WhenReleaseIsCalled() external givenPortalIsInitialized {
    // it should revert
    underlying.mint(address(portal), 1 ether);
    vm.expectRevert(Errors.OxidePortal__ZeroReleaseTarget.selector);
    vm.prank(address(pool));
    portal.release(1 ether, address(0));
  }

  function test_GivenNonPoolCallerCallsRelease_WhenReleaseIsCalled() external givenPortalIsInitialized {
    // it should reject the call so only the Pool can drain accrued tips
    address payee = address(0xBEEF);
    underlying.mint(address(portal), 1 ether);

    vm.expectRevert(Errors.OxidePortal__NotPool.selector);
    vm.prank(USER);
    portal.release(1 ether, payee);
  }

  function test_GivenNonPoolCaller_WhenProcessWithdrawalIsCalled() external givenPortalIsInitialized {
    // it should reject the call so only the Pool can route through the dispatcher
    bytes memory processData = abi.encodePacked(IOxidePortal.withdraw.selector, bytes(""));
    vm.expectRevert(Errors.OxidePortal__NotPool.selector);
    vm.prank(USER);
    portal.processWithdrawal(processData);
  }

  function test_GivenEmptyProcessData_WhenProcessWithdrawalIsCalled() external givenPortalIsInitialized {
    // it should reject the call since there is no selector to dispatch on
    vm.expectRevert(Errors.Decoder__ProcessDataTooShort.selector);
    vm.prank(address(pool));
    portal.processWithdrawal(hex"");
  }

  function test_GivenUnknownSelector_WhenProcessWithdrawalIsCalled() external givenPortalIsInitialized {
    // it should revert with the unrecognised selector echoed back
    bytes4 fake = bytes4(0xDEADBEEF);
    vm.expectRevert(abi.encodeWithSelector(Errors.OxidePortal__UnsupportedOperation.selector, fake));
    vm.prank(address(pool));
    portal.processWithdrawal(abi.encodePacked(fake));
  }

  function test_GivenPoolDispatchesWithdraw_WhenProcessWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-dispatch-withdraw")
  {
    // it should run the withdraw path and return the Portal-confirmed processor reward context
    WithdrawParams memory p = _defaultWithdrawParams();
    p.processorTip = 1 ether;
    p.proverTip = 2 ether;
    uint256 expectedRecipientAmount = p.amount - p.processorTip - p.proverTip;
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    bytes memory processData = abi.encodePacked(
      IOxidePortal.withdraw.selector,
      abi.encode(
        IOxidePortal.WithdrawArgs({
          content: _content(p),
          epochNumber: p.epochNumber,
          numCheckpointsInEpoch: 1,
          leafIndex: p.leafIndex,
          path: path,
          checkpointNumber: p.checkpointNumber,
          withdrawalId: p.withdrawalId,
          teeSignature: sig
        })
      )
    );

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, expectedRecipientAmount);

    vm.prank(address(pool));
    ITippedPortal.RewardContext memory ctx = portal.processWithdrawal(processData);

    assertEq(ctx.operationSelector, IOxidePortal.withdraw.selector);
    assertEq(ctx.epochNumber, p.epochNumber);
    assertEq(ctx.messageLeafIndex, p.leafIndex);
    assertEq(ctx.tip, p.processorTip);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + expectedRecipientAmount);
    assertEq(underlying.balanceOf(address(portal)), p.processorTip + p.proverTip);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));
  }
}

contract OxidePortalWithdrawFpcCutTest is OxidePortalBase {
  uint256 internal constant CUT = 25e16;

  function setUp() public override {
    fpcFundingCut = CUT;
    super.setUp();
  }

  function test_GivenValidWithdrawal_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-cut-happy")
  {
    // it should skim the cut to the funder and pay the recipient the remainder
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount - CUT);

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount - CUT);
    assertEq(underlying.balanceOf(FPC_FUNDER), CUT);
    assertEq(underlying.balanceOf(address(portal)), 0);
  }

  function test_GivenProverTip_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-cut-tip")
  {
    // it should take the cut on top of the tips and keep the tip in escrow
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 2 ether;
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount - p.proverTip - CUT);
    assertEq(underlying.balanceOf(FPC_FUNDER), CUT);
    assertEq(underlying.balanceOf(address(portal)), p.proverTip);
  }

  function test_GivenNetBelowCut_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-cut-dust")
  {
    // it should cap the cut at the net amount so the withdrawal clears instead of reverting
    WithdrawParams memory p = _defaultWithdrawParams();
    p.amount = CUT / 2;
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, 0);

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore);
    assertEq(underlying.balanceOf(FPC_FUNDER), p.amount);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));
  }

  function test_GivenPortalIsFrozen_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-cut-frozen")
  {
    // it should waive the cut on post-freeze finalization of a pre-freeze withdrawal
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = 1;
    _setCheckpoint(2);
    _freezeAsOwner();

    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertEq(underlying.balanceOf(FPC_FUNDER), 0);
  }
}
