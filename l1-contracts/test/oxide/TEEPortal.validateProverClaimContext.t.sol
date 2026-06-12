// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ITippedPortal} from "@atlatl/interfaces/ITippedPortal.sol";
import {TEEPortal} from "@oxide/TEEPortal.sol";
import {ITEEPortal} from "@oxide/interfaces/ITEEPortal.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {TEEPortalBase} from "@test/oxide/TEEPortalBase.t.sol";

contract TEEPortalValidateProverClaimContextTest is TEEPortalBase {
  function _withdrawClaimData(WithdrawParams memory _p, bytes memory _sig) internal pure returns (bytes memory) {
    return abi.encodePacked(
      ITEEPortal.withdraw.selector,
      abi.encode(
        ITEEPortal.ProverClaimArgs({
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
      ITEEPortal.refundWithdrawal.selector,
      abi.encode(
        ITEEPortal.ProverClaimRefundWithdrawalArgs({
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

  // ── withdraw branch ──

  function test_GivenWithdrawSelectorAndValidClaim_WhenValidateProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-happy")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 4 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.prank(USER);
    (bytes32 messageContent, ITippedPortal.RewardContext memory ctx) =
      portal.validateProverClaimContext(_withdrawClaimData(p, sig));

    assertEq(messageContent, _contentHash(p));
    assertEq(ctx.operationSelector, ITEEPortal.withdraw.selector);
    assertEq(ctx.epochNumber, p.epochNumber);
    assertEq(ctx.checkpointNumber, p.checkpointNumber);
    assertEq(ctx.messageLeafIndex, p.leafIndex);
    assertEq(ctx.tip, p.proverTip);
  }

  function test_GivenWithdrawSelectorAndUnknownCheckpoint_WhenValidateProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-unknown-checkpoint")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 1 ether;
    p.checkpointNumber = p.checkpointNumber + 100;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(TEEPortal.UnknownCheckpoint.selector);
    portal.validateProverClaimContext(_withdrawClaimData(p, sig));
  }

  function test_GivenWithdrawSelectorAndUnregisteredTee_WhenValidateProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-unreg");
    bytes memory sig = _signTee(unregisteredPk, _finalDigest(p));

    vm.expectRevert(TEEPortal.UnregisteredTEE.selector);
    portal.validateProverClaimContext(_withdrawClaimData(p, sig));
  }

  function test_GivenWithdrawSelectorAndFrozenAtFreezeEpoch_WhenValidateProverClaimContext_ThenReverts()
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

    vm.expectRevert(TEEPortal.EpochAfterFreeze.selector);
    portal.validateProverClaimContext(_withdrawClaimData(p, sig));
  }

  function test_GivenWithdrawSelectorAndFrozenBeforeFreeze_WhenValidateProverClaimContext()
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

    (, ITippedPortal.RewardContext memory ctx) = portal.validateProverClaimContext(_withdrawClaimData(p, sig));
    assertEq(ctx.epochNumber, p.epochNumber);
    assertEq(ctx.operationSelector, ITEEPortal.withdraw.selector);
  }

  // ── refundWithdrawal branch ──

  function test_GivenRefundSelectorNotFrozen_WhenValidateProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-not-frozen")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(TEEPortal.NotFrozen.selector);
    portal.validateProverClaimContext(_refundClaimData(p, new bytes32[](0), sig));
  }

  function test_GivenRefundSelectorAndEpochAfterFreeze_WhenValidateProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-after-freeze")
    givenPortalIsFrozen
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber() + 1;
    bytes memory sig = _signTee(teePk, _frozenRefundDigest(p));

    vm.expectRevert(TEEPortal.EpochAfterFreeze.selector);
    portal.validateProverClaimContext(_refundClaimData(p, new bytes32[](0), sig));
  }

  function test_GivenRefundSelectorAndEpochBeforeFreeze_WhenValidateProverClaimContext_ThenReverts()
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

    vm.expectRevert(TEEPortal.EpochAfterFreeze.selector);
    portal.validateProverClaimContext(_refundClaimData(p, new bytes32[](0), sig));
  }

  function test_GivenRefundSelectorAndFreezeEpochWithValidFrozenPath_WhenValidateProverClaimContext()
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

    (, ITippedPortal.RewardContext memory ctx) = portal.validateProverClaimContext(_refundClaimData(p, frozenPath, sig));
    assertEq(ctx.operationSelector, ITEEPortal.refundWithdrawal.selector);
    assertEq(ctx.epochNumber, p.epochNumber);
  }

  function test_GivenRefundSelectorAndFreezeEpochWithBadFrozenPath_WhenValidateProverClaimContext_ThenReverts()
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
    portal.validateProverClaimContext(_refundClaimData(p, frozenPath, sig));
  }

  // ── dispatch ──

  function test_GivenUnknownSelector_WhenValidateProverClaimContext_ThenReverts() external givenPortalIsInitialized {
    bytes4 fake = bytes4(0xDEADBEEF);
    bytes memory data = abi.encodePacked(fake);
    vm.expectRevert(abi.encodeWithSelector(TEEPortal.UnsupportedOperation.selector, fake));
    portal.validateProverClaimContext(data);
  }

  function test_L2PortalReturnsInitializedAddress() external givenPortalIsInitialized {
    assertEq(portal.L2_PORTAL(), L2_PORTAL);
  }
}
