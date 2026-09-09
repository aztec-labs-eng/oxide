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
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _withdraw(p, path, sig);

    vm.expectRevert(Errors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    _withdraw(p, path, sig);
  }

  function test_GivenSignerIsUnregistered_WhenWithdrawIsCalled() external givenPortalIsInitialized {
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
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__PoolMustUseDispatch.selector);
    vm.prank(address(pool));
    _withdraw(p, path, sig);
  }

  function test_GivenPoolCallsRelease_WhenReleaseIsCalled() external givenPortalIsInitialized {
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
    underlying.mint(address(portal), 1 ether);
    vm.expectRevert(Errors.OxidePortal__ZeroReleaseTarget.selector);
    vm.prank(address(pool));
    portal.release(1 ether, address(0));
  }

  function test_GivenNonPoolCallerCallsRelease_WhenReleaseIsCalled() external givenPortalIsInitialized {
    address payee = address(0xBEEF);
    underlying.mint(address(portal), 1 ether);

    vm.expectRevert(Errors.OxidePortal__NotPool.selector);
    vm.prank(USER);
    portal.release(1 ether, payee);
  }

  function test_GivenNonPoolCaller_WhenProcessWithdrawalIsCalled() external givenPortalIsInitialized {
    bytes memory processData = abi.encodePacked(IOxidePortal.withdraw.selector, bytes(""));
    vm.expectRevert(Errors.OxidePortal__NotPool.selector);
    vm.prank(USER);
    portal.processWithdrawal(processData);
  }

  function test_GivenEmptyProcessData_WhenProcessWithdrawalIsCalled() external givenPortalIsInitialized {
    vm.expectRevert(Errors.Decoder__ProcessDataTooShort.selector);
    vm.prank(address(pool));
    portal.processWithdrawal(hex"");
  }

  function test_GivenUnknownSelector_WhenProcessWithdrawalIsCalled() external givenPortalIsInitialized {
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
