// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxidePortal} from "@core/OxidePortal.sol";
import {Caps} from "@core/Caps.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IWithdrawalExecutor} from "@core/interfaces/IWithdrawalExecutor.sol";
import {IProverSubsidyManager} from "@core/interfaces/IProverSubsidyManager.sol";

contract RevertingWithdrawalExecutor is IWithdrawalExecutor {
  error ExecutorReverted();

  function execute(IERC20, uint256, bytes calldata, bytes calldata) external pure {
    revert ExecutorReverted();
  }
}

contract GasBurningWithdrawalExecutor is IWithdrawalExecutor {
  function execute(IERC20, uint256, bytes calldata, bytes calldata) external pure {
    assembly {
      for {} 1 {} {}
    }
  }
}

contract NestedWithdrawalExecutor is IWithdrawalExecutor {
  IOxidePortal internal immutable PORTAL;
  bytes internal nestedCall;
  bool public nestedCallBlocked;

  constructor(IOxidePortal _portal) {
    PORTAL = _portal;
  }

  function setNestedCall(bytes calldata _nestedCall) external {
    nestedCall = _nestedCall;
  }

  function execute(IERC20, uint256, bytes calldata, bytes calldata) external {
    (bool success,) = address(PORTAL).call(nestedCall);
    nestedCallBlocked = !success;
  }
}

contract ReenteringWithdrawalExecutor is IWithdrawalExecutor {
  IOxidePortal internal immutable PORTAL;
  bool public reentryBlocked;

  constructor(IOxidePortal _portal) {
    PORTAL = _portal;
  }

  function execute(IERC20, uint256, bytes calldata, bytes calldata) external {
    (bool success,) = address(PORTAL)
      .call(
        abi.encodeCall(
          IOxidePortal.claimProverTips, (new IOxidePortal.ProverClaim[](0), IProverSubsidyManager(address(0)))
        )
      );
    reentryBlocked = !success;
  }
}

contract RedepositingWithdrawalExecutor is IWithdrawalExecutor {
  IOxidePortal internal immutable PORTAL;

  constructor(IOxidePortal _portal) {
    PORTAL = _portal;
  }

  function execute(IERC20 _asset, uint256 _amount, bytes calldata, bytes calldata) external {
    _asset.approve(address(PORTAL), _amount);
    PORTAL.deposit(bytes32(uint256(1)), _amount);
  }
}

contract OxidePortalWithdrawTest is OxidePortalBase {
  function test_GivenPayloadHashMismatch_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-payload-mismatch")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));
    p.userPayload = abi.encode(address(0xBEEF), 0);

    vm.expectRevert(Errors.OxidePortal__UserPayloadHashMismatch.selector);
    _withdraw(p, path, sig);

    assertFalse(portal.$isWithdrawalSpent(p.withdrawalId));
    assertEq(outbox.callCount(), 0);
  }

  function test_GivenExecutorReverts_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-revert")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.executor = address(new RevertingWithdrawalExecutor());
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(RevertingWithdrawalExecutor.ExecutorReverted.selector);
    _withdraw(p, path, sig);

    assertFalse(portal.$isWithdrawalSpent(p.withdrawalId));
    assertEq(outbox.callCount(), 0);
    assertEq(underlying.balanceOf(address(portal)), p.amount);
  }

  function test_GivenExecutorRunsOutOfGas_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-oog")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.executor = address(new GasBurningWithdrawalExecutor());
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));
    IOxidePortal.WithdrawArgs memory args = IOxidePortal.WithdrawArgs({
      content: _content(p),
      userPayload: p.userPayload,
      relayerPayload: p.relayerPayload,
      epochNumber: p.epochNumber,
      numCheckpointsInEpoch: 1,
      leafIndex: p.leafIndex,
      path: path,
      checkpointNumber: p.checkpointNumber,
      withdrawalId: p.withdrawalId,
      teeSignature: sig
    });

    (bool success,) = address(portal).call{gas: 2_000_000}(abi.encodeCall(IOxidePortal.withdraw, (args)));

    assertFalse(success);
    assertFalse(portal.$isWithdrawalSpent(p.withdrawalId));
    assertEq(outbox.callCount(), 0);
    assertEq(underlying.balanceOf(address(portal)), p.amount);
  }

  function test_GivenExecutorStartsNestedWithdrawal_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-nested")
  {
    NestedWithdrawalExecutor executor = new NestedWithdrawalExecutor(portal);
    WithdrawParams memory outer = _defaultWithdrawParams();
    outer.executor = address(executor);
    WithdrawParams memory nested = _defaultWithdrawParams();
    nested.executor = address(executor);
    nested.withdrawalId = bytes32(uint256(2));
    nested.randomness = 2;
    nested.leafIndex = 1;
    bytes32[] memory path = _dummyPath();
    bytes memory nestedSig = _signTee(teePk, _finalDigest(nested));
    IOxidePortal.WithdrawArgs memory nestedArgs = IOxidePortal.WithdrawArgs({
      content: _content(nested),
      userPayload: nested.userPayload,
      relayerPayload: nested.relayerPayload,
      epochNumber: nested.epochNumber,
      numCheckpointsInEpoch: 1,
      leafIndex: nested.leafIndex,
      path: path,
      checkpointNumber: nested.checkpointNumber,
      withdrawalId: nested.withdrawalId,
      teeSignature: nestedSig
    });
    executor.setNestedCall(abi.encodeCall(IOxidePortal.withdraw, (nestedArgs)));
    underlying.mint(address(portal), outer.amount + nested.amount);

    _withdraw(outer, path, _signTee(teePk, _finalDigest(outer)));

    assertTrue(executor.nestedCallBlocked());
    assertTrue(portal.$isWithdrawalSpent(outer.withdrawalId));
    assertFalse(portal.$isWithdrawalSpent(nested.withdrawalId));
  }

  function test_GivenExecutorReceivesWithdrawalValue_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-value")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    ReenteringWithdrawalExecutor executor = new ReenteringWithdrawalExecutor(portal);
    p.executor = address(executor);
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));
    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(address(executor)), p.amount);
  }

  function test_GivenExecutorReentersClaim_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-reentry")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    ReenteringWithdrawalExecutor executor = new ReenteringWithdrawalExecutor(portal);
    p.executor = address(executor);
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _withdraw(p, path, sig);

    assertTrue(executor.reentryBlocked());
  }

  function test_GivenExecutorRedeposits_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-redeposit")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    RedepositingWithdrawalExecutor executor = new RedepositingWithdrawalExecutor(portal);
    p.executor = address(executor);
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));
    uint256 inboxCallsBefore = inbox.callCount();

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(address(executor)), 0);
    assertEq(underlying.balanceOf(address(portal)), p.amount);
    assertEq(inbox.callCount(), inboxCallsBefore + 1);
  }

  function test_GivenExecutorIsZero_WhenWithdrawIsCalled() external givenPortalIsInitialized {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.executor = address(0);
    bytes32[] memory path = _dummyPath();

    vm.expectRevert(abi.encodeWithSelector(Errors.OxidePortal__InvalidWithdrawalExecutor.selector, address(0)));
    _withdraw(p, path, "");
  }

  function test_GivenExecutorHasNoCode_WhenWithdrawIsCalled() external givenPortalIsInitialized {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.executor = address(0xBEEF);
    bytes32[] memory path = _dummyPath();

    vm.expectRevert(abi.encodeWithSelector(Errors.OxidePortal__InvalidWithdrawalExecutor.selector, address(0xBEEF)));
    _withdraw(p, path, "");
  }

  function test_GivenPortalIsUninitialized_WhenWithdrawIsCalled() external {
    // it should revert
    bytes32[] memory path = new bytes32[](0);

    WithdrawParams memory p = _defaultWithdrawParams();
    vm.expectRevert(Errors.OxidePortal__Uninitialized.selector);
    portal.withdraw(
      IOxidePortal.WithdrawArgs({
        content: _content(p),
        userPayload: p.userPayload,
        relayerPayload: p.relayerPayload,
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
    emit WithdrawalExecuted(p.withdrawalId, p.executor, p.amount);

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

  function testFuzz_GivenWithdrawalIdIsAlreadySpent_WhenWithdrawIsCalled(bytes32 _withdrawalId)
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-replay-fuzz")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.withdrawalId = _withdrawalId;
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

  function test_GivenExecutorWasTampered_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-tamper-recipient")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    address tamperedExecutor = address(new RevertingWithdrawalExecutor());
    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    portal.withdraw(
      IOxidePortal.WithdrawArgs({
        content: IOxidePortal.WithdrawContent({
          executor: tamperedExecutor,
          userPayloadHash: _content(p).userPayloadHash,
          amount: p.amount,
          proverTip: p.proverTip,
          randomness: p.randomness
        }),
        userPayload: p.userPayload,
        relayerPayload: p.relayerPayload,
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
          executor: p.executor,
          userPayloadHash: _content(p).userPayloadHash,
          amount: p.amount + 1,
          proverTip: p.proverTip,
          randomness: p.randomness
        }),
        userPayload: p.userPayload,
        relayerPayload: p.relayerPayload,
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
        content: _content(p),
        userPayload: p.userPayload,
        relayerPayload: p.relayerPayload,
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

  function test_GivenExecutorPaysRelayerTip_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-direct-processor-tip")
  {
    // it should pay the committed relayer tip to the caller
    WithdrawParams memory p = _defaultWithdrawParams();
    uint256 relayerTip = 1 ether;
    p.userPayload = abi.encode(p.recipient, relayerTip);
    p.userPayloadHash = Hash.sha256ToField(p.userPayload);
    p.relayerPayload = abi.encode(address(this), address(0));
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    uint256 callerBalanceBefore = underlying.balanceOf(address(this));
    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(address(this)), callerBalanceBefore + relayerTip);
    assertEq(underlying.balanceOf(address(portal)), 0);
  }

  function test_GivenDirectCallerSubmitsProverTip_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-direct-prover-tip")
  {
    // it should accept the direct call and leave the prover tip in escrow for eligible provers
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 2 ether;
    uint256 expectedRecipientAmount = p.amount - p.proverTip;
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawalExecuted(p.withdrawalId, p.executor, expectedRecipientAmount);

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + expectedRecipientAmount);
    assertEq(underlying.balanceOf(address(portal)), p.proverTip);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId));
  }

  function test_GivenPlainWithdrawalTips_WhenWithdrawIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-plain-withdrawal-tips")
  {
    // it should let the committed executor pay the relayer tip to the caller
    WithdrawParams memory p = _defaultWithdrawParams();
    uint256 relayerTip = 1 ether;
    p.userPayload = abi.encode(p.recipient, relayerTip);
    p.userPayloadHash = Hash.sha256ToField(p.userPayload);
    p.relayerPayload = abi.encode(address(this), address(0));
    p.proverTip = 2 ether;
    uint256 expectedRecipientAmount = p.amount - relayerTip - p.proverTip;
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    IOxidePortal.WithdrawArgs memory args = IOxidePortal.WithdrawArgs({
      content: _content(p),
      userPayload: p.userPayload,
      relayerPayload: p.relayerPayload,
      epochNumber: p.epochNumber,
      numCheckpointsInEpoch: 1,
      leafIndex: p.leafIndex,
      path: path,
      checkpointNumber: p.checkpointNumber,
      withdrawalId: p.withdrawalId,
      teeSignature: sig
    });

    uint256 callerBalanceBefore = underlying.balanceOf(address(this));
    portal.withdraw(args);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + expectedRecipientAmount);
    assertEq(underlying.balanceOf(address(this)), callerBalanceBefore + relayerTip);
    assertEq(underlying.balanceOf(address(portal)), p.proverTip);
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
    emit WithdrawalExecuted(p.withdrawalId, p.executor, p.amount - CUT);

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
    emit WithdrawalExecuted(p.withdrawalId, p.executor, 0);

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
