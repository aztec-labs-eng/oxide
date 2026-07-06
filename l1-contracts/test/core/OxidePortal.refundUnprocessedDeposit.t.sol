// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {Caps} from "@core/Caps.sol";
import {Decoder} from "@core/lib/Decoder.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";

contract OxidePortalRefundUnprocessedDepositTest is OxidePortalBase {
  bytes32 internal constant DEFAULT_MESSAGE_HASH = bytes32(uint256(0xDEEDF0));
  uint256 internal constant DEFAULT_MESSAGE_LEAF_INDEX = 5000;
  bytes32 internal constant DEFAULT_SILOED_NULLIFIER = bytes32(uint256(0xBEEF01));

  uint256 internal constant SUBTREE_SIZE = 1 << Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT;

  /// @dev Build the L1 inbox subtree root matching `(messageHash, messageLeafIndex)`. Mirrors
  ///      MerkleLib.verifyMembership's sha256ToField hashing rule.
  function _inboxSubtreeRootFromPath(bytes32 leaf, uint256 leafIndexInSubtree, bytes32[] memory path)
    internal
    pure
    returns (bytes32 root)
  {
    root = leaf;
    for (uint256 i = 0; i < path.length; i++) {
      bool isRight = ((leafIndexInSubtree >> i) & 1) == 1;
      root = isRight ? Hash.sha256ToField(bytes.concat(path[i], root)) : Hash.sha256ToField(bytes.concat(root, path[i]));
    }
  }

  /// @dev A 10-deep sibling path of zero hashes - good enough for the mock inbox; combined with
  ///      `_inboxSubtreeRootFromPath` the test can prime the inbox to accept this specific
  ///      `(messageHash, subtreeIndex)` pair.
  function _defaultInboxSiblingPath() internal pure returns (bytes32[] memory path) {
    path = new bytes32[](10);
  }

  function _primeInbox(bytes32 messageHash, uint256 messageLeafIndex)
    internal
    returns (uint256 checkpointNumber, bytes32[] memory inboxSiblingPath)
  {
    checkpointNumber = (messageLeafIndex / SUBTREE_SIZE) + Constants.INITIAL_CHECKPOINT_NUMBER;
    uint256 subtreeIndex = messageLeafIndex % SUBTREE_SIZE;
    inboxSiblingPath = _defaultInboxSiblingPath();
    bytes32 subtreeRoot = _inboxSubtreeRootFromPath(messageHash, subtreeIndex, inboxSiblingPath);
    inbox.setRoot(checkpointNumber, subtreeRoot);
    inbox.setInProgress(uint64(checkpointNumber + 1));
  }

  function test_revertsWhenPortalIsNotInitialized() external {
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig;
    bytes32[] memory path = _defaultInboxSiblingPath();

    vm.expectRevert(Errors.OxidePortal__Uninitialized.selector);
    _refundUnprocessedDeposit(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, path, proof, sig
    );
  }

  function test_revertsWhenPortalIsNotFrozen() external givenPortalIsInitialized {
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = "";
    bytes32[] memory path = _defaultInboxSiblingPath();

    vm.expectRevert(Errors.OxidePortal__NotFrozen.selector);
    _refundUnprocessedDeposit(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, path, proof, sig
    );
  }

  function test_revertsWhenGivenZeroNullifier() external givenPortalIsInitialized givenPortalIsFrozen {
    // The zero nullifier is the padding sentinel; it must never count as a real refund.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = "";
    bytes32[] memory path = _defaultInboxSiblingPath();

    vm.expectRevert(Errors.OxidePortal__ZeroRefundNullifier.selector);
    _refundUnprocessedDeposit(p, bytes32(0), DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, path, proof, sig);
  }

  function test_revertsOnDoubleSpend()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-replay")
    givenPortalIsFrozen
  {
    // it should revert on the second call against the same siloed nullifier
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";

    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    bytes32[] memory publicInputs = _unprocessedDepositRefundPublicInputs(
      p.recipient, p.amount, p.processorTip, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
    );
    unprocessedDepositRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(
      teePk,
      _unprocessedDepositRefundFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );
    _refundUnprocessedDeposit(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );

    vm.expectRevert(
      abi.encodeWithSelector(Errors.OxidePortal__RefundNullifierAlreadySpent.selector, DEFAULT_SILOED_NULLIFIER)
    );
    _refundUnprocessedDeposit(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );
  }

  function test_revertsWhenAmountExceedsTxLimit()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-over-cap")
    givenPortalIsFrozen
  {
    // it should revert before verifying inbox membership so a refund cannot exceed the per-tx cap
    WithdrawParams memory p = _defaultWithdrawParams();
    p.amount = OxideConstants.TX_AMOUNT_CAP + 1;
    bytes32[] memory path = _defaultInboxSiblingPath();
    bytes memory sig = _signTee(
      teePk,
      _unprocessedDepositRefundFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    _refundUnprocessedDeposit(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, path, hex"c0ffee", sig
    );
  }

  function test_revertsOnDoubleSpendViaFrozenDepositPath()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-cross-path-replay")
    givenPortalIsFrozen
  {
    // Defense-in-depth: even if the structural boundary check were bypassed, the same siloed nullifier already
    // recorded by the frozen-deposit path blocks the unprocessed-deposit refund. Emulate the frozen-deposit path by
    // writing the nullifier directly via that entry point, then assert the unprocessed-deposit path reverts on
    // the shared replay guard.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";

    // Prime the frozen-deposit path with `DEFAULT_SILOED_NULLIFIER` so it lands in `$isRefundNullifierSpent`.
    underlying.mint(address(portal), p.amount);
    bytes32[] memory frozenDepositPublicInputs =
      _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, DEFAULT_SILOED_NULLIFIER);
    frozenDepositRefundVerifier.setExpected(proof, frozenDepositPublicInputs);
    bytes memory frozenDepositSig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, frozenDepositSig);
    assertTrue(portal.$isRefundNullifierSpent(DEFAULT_SILOED_NULLIFIER));

    // Now try the unprocessed-deposit path with the same nullifier — should hit the shared guard.
    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    bytes memory sig = _signTee(
      teePk,
      _unprocessedDepositRefundFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    vm.expectRevert(
      abi.encodeWithSelector(Errors.OxidePortal__RefundNullifierAlreadySpent.selector, DEFAULT_SILOED_NULLIFIER)
    );
    _refundUnprocessedDeposit(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );
  }

  function test_revertsOnSignatureFromUnregisteredTEE() external givenPortalIsInitialized givenPortalIsFrozen {
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-unprocessed-unregistered");
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    bytes32[] memory publicInputs = _unprocessedDepositRefundPublicInputs(
      p.recipient, p.amount, p.processorTip, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
    );
    unprocessedDepositRefundVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(
      unregisteredPk,
      _unprocessedDepositRefundFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    _refundUnprocessedDeposit(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );
  }

  function test_cannotReplayAuthSignatureFromFrozenDepositPath()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-wrong-domain")
    givenPortalIsFrozen
  {
    // Cross-domain signature replay: a frozen-deposit signature must NOT validate for the unprocessed-deposit path.
    // The two domains pad with different `TEE_SIG_DOMAIN_*` bytes, so ECDSA recovery against the unprocessed-deposit
    // digest yields a junk address.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    bytes32[] memory publicInputs = _unprocessedDepositRefundPublicInputs(
      p.recipient, p.amount, p.processorTip, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
    );
    unprocessedDepositRefundVerifier.setExpected(proof, publicInputs);

    bytes memory wrongDomainSig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    _refundUnprocessedDeposit(
      p,
      DEFAULT_SILOED_NULLIFIER,
      DEFAULT_MESSAGE_HASH,
      DEFAULT_MESSAGE_LEAF_INDEX,
      inboxSiblingPath,
      proof,
      wrongDomainSig
    );
  }

  function test_refundUnprocessedDepositHappyPath()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed")
    givenPortalIsFrozen
  {
    // it should verify the Noir proof against the freeze archive public inputs
    // it should mark the siloed nullifier as spent
    // it should release escrowed tokens
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";

    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);

    bytes32[] memory publicInputs = _unprocessedDepositRefundPublicInputs(
      p.recipient, p.amount, p.processorTip, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
    );
    assertEq(publicInputs.length, OxideConstants.UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT);
    assertEq(publicInputs[0], bytes32(block.chainid));
    assertEq(publicInputs[1], bytes32(portal.ROLLUP_VERSION()));
    assertEq(publicInputs[2], bytes32(uint256(uint160(address(portal)))));
    assertEq(publicInputs[3], portal.$freezeArchive());
    assertEq(publicInputs[4], bytes32(p.amount));
    assertEq(publicInputs[5], bytes32(p.processorTip));
    assertEq(publicInputs[6], bytes32(uint256(uint160(p.recipient))));
    assertEq(publicInputs[7], DEFAULT_MESSAGE_HASH);
    assertEq(publicInputs[8], bytes32(DEFAULT_MESSAGE_LEAF_INDEX));
    assertEq(publicInputs[9], DEFAULT_SILOED_NULLIFIER);
    unprocessedDepositRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(
      teePk,
      _unprocessedDepositRefundFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    _refundUnprocessedDeposit(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isRefundNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenPoolDispatchesRefundUnprocessedDeposit_WhenProcessWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-dispatch-unprocessed")
    givenPortalIsFrozen
  {
    // it should route the operation through the Pool dispatcher; the returned context carries the
    // L1 inbox messageLeafIndex (anchored at the freeze snapshot) and a zero processor tip
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";

    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    bytes32[] memory publicInputs = _unprocessedDepositRefundPublicInputs(
      p.recipient, p.amount, p.processorTip, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
    );
    unprocessedDepositRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(
      teePk,
      _unprocessedDepositRefundFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundUnprocessedDeposit.selector,
      abi.encode(
        IOxidePortal.RefundUnprocessedDepositArgs({
          recipient: p.recipient,
          amount: p.amount,
          processorTip: p.processorTip,
          siloedNullifier: DEFAULT_SILOED_NULLIFIER,
          messageHash: DEFAULT_MESSAGE_HASH,
          messageLeafIndex: DEFAULT_MESSAGE_LEAF_INDEX,
          inboxSiblingPath: inboxSiblingPath,
          proof: proof,
          teeSignature: sig
        })
      )
    );

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    vm.prank(address(pool));
    ITippedPortal.RewardContext memory ctx = portal.processWithdrawal(processData);

    assertEq(ctx.operationSelector, IOxidePortal.refundUnprocessedDeposit.selector);
    assertEq(ctx.epochNumber, portal.$freezeEpochNumber());
    assertEq(ctx.checkpointNumber, portal.$freezeCheckpointNumber());
    assertEq(ctx.messageLeafIndex, DEFAULT_MESSAGE_LEAF_INDEX);
    assertEq(ctx.tip, 0);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isRefundNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenPoolDispatchesTippedRefundUnprocessedDeposit_ThenRecipientReceivesNetOfTip()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-dispatch-unprocessed-tipped")
    givenPortalIsFrozen
  {
    // it should release `amount - processorTip` to the recipient and retain the tip in escrow
    WithdrawParams memory p = _defaultWithdrawParams();
    p.processorTip = 5 ether;
    bytes memory proof = hex"c0ffee";

    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    bytes32[] memory publicInputs = _unprocessedDepositRefundPublicInputs(
      p.recipient, p.amount, p.processorTip, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
    );
    unprocessedDepositRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    uint256 portalBalanceBefore = underlying.balanceOf(address(portal));
    bytes memory sig = _signTee(
      teePk,
      _unprocessedDepositRefundFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundUnprocessedDeposit.selector,
      abi.encode(
        IOxidePortal.RefundUnprocessedDepositArgs({
          recipient: p.recipient,
          amount: p.amount,
          processorTip: p.processorTip,
          siloedNullifier: DEFAULT_SILOED_NULLIFIER,
          messageHash: DEFAULT_MESSAGE_HASH,
          messageLeafIndex: DEFAULT_MESSAGE_LEAF_INDEX,
          inboxSiblingPath: inboxSiblingPath,
          proof: proof,
          teeSignature: sig
        })
      )
    );

    uint256 expectedRecipientAmount = p.amount - p.processorTip;
    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, expectedRecipientAmount);

    vm.prank(address(pool));
    ITippedPortal.RewardContext memory ctx = portal.processWithdrawal(processData);

    assertEq(ctx.tip, p.processorTip);
    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + expectedRecipientAmount);
    // The tip stays in the portal's escrow for the Pool to drain via `release`.
    assertEq(underlying.balanceOf(address(portal)), portalBalanceBefore - expectedRecipientAmount);
  }
}
