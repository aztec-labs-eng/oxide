// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";

contract OxidePortalConsumeProverClaimContextTest is OxidePortalBase {
  function _withdrawClaimData(WithdrawParams memory _p, bytes memory _sig) internal pure returns (bytes memory) {
    return abi.encodePacked(
      IOxidePortal.withdraw.selector,
      abi.encode(
        IOxidePortal.ProverClaimArgs({
          content: _content(_p),
          epochNumber: _p.epochNumber,
          leafIndex: _p.leafIndex,
          checkpointNumber: _p.checkpointNumber,
          withdrawalId: _p.withdrawalId,
          teeSignature: _sig
        })
      )
    );
  }

  function _refundClaimData(WithdrawParams memory _p, bytes32[] memory _frozenPath, bytes memory _sig)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encodePacked(
      IOxidePortal.refundWithdrawal.selector,
      abi.encode(
        IOxidePortal.ProverClaimRefundWithdrawalArgs({
          content: _content(_p),
          epochNumber: _p.epochNumber,
          leafIndex: _p.leafIndex,
          checkpointNumber: _p.checkpointNumber,
          frozenPath: _frozenPath,
          withdrawalId: _p.withdrawalId,
          teeSignature: _sig
        })
      )
    );
  }

  function _frozenRefundDigest(WithdrawParams memory _p) internal view returns (bytes32) {
    return _teeWithdrawalFinalDigest(portal.$freezeArchive(), _p.withdrawalId, _messageHash(_p));
  }

  /// @dev `consumeProverClaimContext` is `onlyPool`; pranking the Pool is the only way to reach
  ///      it from a unit test that exercises the Portal directly.
  function _callAsPool(bytes memory _data)
    internal
    returns (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData)
  {
    vm.prank(address(pool));
    return portal.consumeProverClaimContext(_data);
  }

  // ── withdraw branch ──

  function test_GivenWithdrawSelectorAndValidClaim_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-happy")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 4 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData) =
      _callAsPool(_withdrawClaimData(p, sig));

    assertEq(messageContent, _contentHash(p));
    assertEq(operationSelector, IOxidePortal.withdraw.selector);
    assertEq(abi.decode(policyData, (IOxidePortal.OxidePortalProverClaimPolicyData)).recipient, p.recipient);
    assertEq(tip, p.proverTip);
  }

  function test_GivenWithdrawSelectorAndUnknownCheckpoint_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-unknown-checkpoint")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 1 ether;
    p.checkpointNumber = p.checkpointNumber + 100;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__UnknownCheckpoint.selector);
    _callAsPool(_withdrawClaimData(p, sig));
  }

  function test_GivenWithdrawSelectorAndUnregisteredTee_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-unreg");
    bytes memory sig = _signTee(unregisteredPk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__UnregisteredTEE.selector);
    _callAsPool(_withdrawClaimData(p, sig));
  }

  function test_GivenWithdrawSelectorAndFrozenAtFreezeEpoch_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-freeze-epoch")
    givenPortalIsFrozen
  {
    // Strict `<`: even epoch == freezeEpoch must go through the refundWithdrawal branch so the
    // freeze-time out-hash membership check runs.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber();
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__EpochNotBeforeFreeze.selector);
    _callAsPool(_withdrawClaimData(p, sig));
  }

  function test_GivenWithdrawSelectorAndFrozenBeforeFreeze_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-pre-freeze")
    givenPortalIsFrozen
  {
    // Earlier epochs were sealed before freeze — the current outbox root for them is final, so
    // the withdraw branch can validate against the per-checkpoint archive.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber() - 1;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    (,,, bytes memory policyData) = _callAsPool(_withdrawClaimData(p, sig));
    assertEq(abi.decode(policyData, (IOxidePortal.OxidePortalProverClaimPolicyData)).recipient, p.recipient);
  }

  // ── refundWithdrawal branch ──

  function test_GivenRefundSelectorNotFrozen_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-not-frozen")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__NotFrozen.selector);
    _callAsPool(_refundClaimData(p, new bytes32[](0), sig));
  }

  function test_GivenRefundSelectorAndEpochAfterFreeze_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-after-freeze")
    givenPortalIsFrozen
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber() + 1;
    bytes memory sig = _signTee(teePk, _frozenRefundDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__NotFreezeEpoch.selector);
    _callAsPool(_refundClaimData(p, new bytes32[](0), sig));
  }

  function test_GivenRefundSelectorAndEpochBeforeFreeze_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-pre-freeze")
    givenPortalIsFrozen
  {
    // Epochs strictly older than the freeze epoch don't need the snapshot membership check and
    // must use the withdraw branch instead. The refundWithdrawal branch only services freeze-epoch
    // messages.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber() - 1;
    bytes memory sig = _signTee(teePk, _frozenRefundDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__NotFreezeEpoch.selector);
    _callAsPool(_refundClaimData(p, new bytes32[](0), sig));
  }

  function test_GivenRefundSelectorAndFreezeEpochWithValidFrozenPath_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-freeze-epoch-ok")
  {
    // Build a depth-1 frozen tree placing the message at leaf 0, set its root as the freeze-time
    // out-hash, then freeze and submit the claim against that snapshot.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.leafIndex = 0;

    bytes32 messageHash = _messageHash(p);
    bytes32[] memory frozenPath = new bytes32[](1);
    frozenPath[0] = bytes32(uint256(0xF11B));
    bytes32 frozenRoot = Hash.sha256ToField(bytes.concat(messageHash, frozenPath[0]));
    _setCheckpoint(p.epochNumber, frozenRoot);

    vm.prank(OWNER);
    portal.freeze();

    bytes memory sig = _signTee(teePk, _frozenRefundDigest(p));

    (, bytes4 operationSelector,, bytes memory policyData) = _callAsPool(_refundClaimData(p, frozenPath, sig));
    assertEq(operationSelector, IOxidePortal.refundWithdrawal.selector);
    IOxidePortal.OxidePortalProverClaimPolicyData memory policy =
      abi.decode(policyData, (IOxidePortal.OxidePortalProverClaimPolicyData));
    assertEq(policy.recipient, p.recipient);
  }

  function test_GivenRefundSelectorAndFreezeEpochWithBadFrozenPath_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-freeze-epoch-bad")
  {
    // Freeze with a snapshot root that doesn't match the claimed leaf — the frozen-path
    // verification fails.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.leafIndex = 0;
    _setCheckpoint(p.epochNumber, bytes32(uint256(0xBADF11B)));
    vm.prank(OWNER);
    portal.freeze();

    bytes32[] memory frozenPath = new bytes32[](1);
    frozenPath[0] = bytes32(uint256(0xF11B));

    bytes memory sig = _signTee(teePk, _frozenRefundDigest(p));

    vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
    _callAsPool(_refundClaimData(p, frozenPath, sig));
  }

  // ── dispatch ──

  function test_GivenUnknownSelector_WhenConsumeProverClaimContext_ThenReverts() external givenPortalIsInitialized {
    bytes4 fake = bytes4(0xDEADBEEF);
    bytes memory data = abi.encodePacked(fake);
    vm.expectRevert(abi.encodeWithSelector(CoreErrors.OxidePortal__UnsupportedOperation.selector, fake));
    _callAsPool(data);
  }

  function test_GivenNonPoolCaller_WhenConsumeProverClaimContext_ThenReverts() external givenPortalIsInitialized {
    // Anyone (e.g. someone holding a leaked TEE signature) calling directly is rejected, so the
    // only path that can mark a withdrawalId as prover-claim-spent is a Pool prover-claim call
    // that actually pays out.
    bytes memory data = abi.encodePacked(IOxidePortal.withdraw.selector);
    vm.expectRevert(CoreErrors.OxidePortal__NotPool.selector);
    portal.consumeProverClaimContext(data);
  }

  function test_GivenSameWithdrawalIdReused_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-replay")
  {
    // One TEE signature can satisfy `consumeProverClaimContext` against multiple outbox leaves
    // with the same content (e.g. duplicate leaves injected by a compromised L2). The
    // `withdrawalId` replay key shuts that down on the second attempt.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 1 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _callAsPool(_withdrawClaimData(p, sig));

    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.OxidePortal__WithdrawalProverClaimAlreadyMade.selector, p.withdrawalId)
    );
    _callAsPool(_withdrawClaimData(p, sig));
  }

  function test_GivenSameWithdrawalIdDifferentLeaf_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-replay-different-leaf")
  {
    // The TEE digest binds `(archive, withdrawalId, messageHash)` — leafIndex is not in the
    // signed payload. A compromised L2 could land the same content at two outbox positions; this
    // test pins that the same `(withdrawalId, sig)` cannot be replayed against a different leaf.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.leafIndex = 10;
    p.proverTip = 1 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _callAsPool(_withdrawClaimData(p, sig));

    p.leafIndex = 11;
    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.OxidePortal__WithdrawalProverClaimAlreadyMade.selector, p.withdrawalId)
    );
    _callAsPool(_withdrawClaimData(p, sig));
  }

  function test_GivenRefundWithdrawalSameWithdrawalIdReused_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-replay")
  {
    // Same replay-key gate on the refund-withdrawal branch.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.leafIndex = 0;
    p.proverTip = 1 ether;

    bytes32 messageHash = _messageHash(p);
    bytes32[] memory frozenPath = new bytes32[](1);
    frozenPath[0] = bytes32(uint256(0xF11B));
    bytes32 frozenRoot = Hash.sha256ToField(bytes.concat(messageHash, frozenPath[0]));
    _setCheckpoint(p.epochNumber, frozenRoot);

    vm.prank(OWNER);
    portal.freeze();

    bytes memory sig = _signTee(teePk, _frozenRefundDigest(p));

    _callAsPool(_refundClaimData(p, frozenPath, sig));

    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.OxidePortal__WithdrawalProverClaimAlreadyMade.selector, p.withdrawalId)
    );
    _callAsPool(_refundClaimData(p, frozenPath, sig));
  }

  function test_L2PortalReturnsInitializedAddress() external givenPortalIsInitialized {
    assertEq(portal.L2_PORTAL(), L2_PORTAL);
  }
}
