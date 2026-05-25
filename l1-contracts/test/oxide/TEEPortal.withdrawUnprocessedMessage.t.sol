// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {TEEPortal} from "@oxide/TEEPortal.sol";
import {TEEPortalBase} from "@test/oxide/TEEPortalBase.t.sol";

contract TEEPortalWithdrawUnprocessedMessageTest is TEEPortalBase {
  bytes32 internal constant DEFAULT_MESSAGE_HASH = bytes32(uint256(0xDEEDF0));
  uint256 internal constant DEFAULT_MESSAGE_LEAF_INDEX = 5000;
  bytes32 internal constant DEFAULT_SILOED_NULLIFIER = bytes32(uint256(0xBEEF01));

  /// @dev Inbox subtree height. Mirrors the chain constant; bound this at compile time so the
  ///      arithmetic in helpers below matches the production contract.
  uint256 internal constant SUBTREE_SIZE = 1 << uint256(10); // 1024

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
    // Leave all entries zero - they form a valid path of empty subtrees against a tree that only
    // contains `messageHash`.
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

  function test_GivenPortalIsUninitialized_WhenWithdrawUnprocessedMessageIsCalled() external {
    // The Uninitialized guard fires before any other check.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig;
    bytes32[] memory path = _defaultInboxSiblingPath();

    vm.expectRevert(TEEPortal.Uninitialized.selector);
    _withdrawUnprocessedMessage(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, path, proof, sig
    );
  }

  function test_GivenPortalIsNotFrozen_WhenWithdrawUnprocessedMessageIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-not-frozen")
  {
    // The unprocessed-message escape is only available after freeze.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(
      teePk,
      _unprocessedMessageEscapeDoorFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );
    bytes32[] memory path = _defaultInboxSiblingPath();

    vm.expectRevert(TEEPortal.NotFrozen.selector);
    _withdrawUnprocessedMessage(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, path, proof, sig
    );
  }

  function test_GivenValidUnprocessedMessageWithdrawal_WhenWithdrawUnprocessedMessageIsCalled()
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

    bytes32[] memory publicInputs = _unprocessedMessageEscapeDoorPublicInputs(
      p.recipient, p.amount, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
    );
    assertEq(publicInputs.length, portal.UNPROCESSED_MESSAGE_ESCAPE_DOOR_PUBLIC_INPUT_COUNT());
    assertEq(publicInputs[0], bytes32(block.chainid));
    assertEq(publicInputs[1], bytes32(portal.ROLLUP_VERSION()));
    assertEq(publicInputs[2], bytes32(uint256(uint160(address(portal)))));
    assertEq(publicInputs[3], portal.$freezeArchive());
    assertEq(publicInputs[4], bytes32(p.amount));
    assertEq(publicInputs[5], bytes32(uint256(uint160(p.recipient))));
    assertEq(publicInputs[6], DEFAULT_MESSAGE_HASH);
    assertEq(publicInputs[7], bytes32(DEFAULT_MESSAGE_LEAF_INDEX));
    assertEq(publicInputs[8], DEFAULT_SILOED_NULLIFIER);
    unprocessedMessageEscapeDoorVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(
      teePk,
      _unprocessedMessageEscapeDoorFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    _withdrawUnprocessedMessage(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isForcedExitNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenZeroSiloedNullifier_WhenWithdrawUnprocessedMessageIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-zero")
    givenPortalIsFrozen
  {
    // The zero nullifier is the padding sentinel; it must never count as a real refund.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(
      teePk, _unprocessedMessageEscapeDoorFinalDigest(p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, bytes32(0))
    );
    bytes32[] memory path = _defaultInboxSiblingPath();

    vm.expectRevert(TEEPortal.ZeroForcedExitNullifier.selector);
    _withdrawUnprocessedMessage(p, bytes32(0), DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, path, proof, sig);
  }

  function test_GivenSiloedNullifierAlreadySpent_WhenWithdrawUnprocessedMessageIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-replay")
    givenPortalIsFrozen
  {
    // it should revert on the second call against the same siloed nullifier
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";

    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    bytes32[] memory publicInputs = _unprocessedMessageEscapeDoorPublicInputs(
      p.recipient, p.amount, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
    );
    unprocessedMessageEscapeDoorVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(
      teePk,
      _unprocessedMessageEscapeDoorFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );
    _withdrawUnprocessedMessage(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );

    vm.expectRevert(
      abi.encodeWithSelector(TEEPortal.ForcedExitNullifierAlreadySpent.selector, DEFAULT_SILOED_NULLIFIER)
    );
    _withdrawUnprocessedMessage(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );
  }

  function test_GivenSiloedNullifierSpentByFrozenMessagePath_WhenWithdrawUnprocessedMessageIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-cross-path-replay")
    givenPortalIsFrozen
  {
    // Defense-in-depth: even if the structural boundary check were bypassed, the same siloed
    // nullifier already recorded by the frozen-message path blocks the unprocessed-message
    // refund. Emulate the frozen-message path by writing the nullifier directly via that entry
    // point, then assert the unprocessed-message path reverts on the shared replay guard.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";

    // Prime the frozen-message path with `DEFAULT_SILOED_NULLIFIER` so it lands in
    // `$isForcedExitNullifierSpent`.
    underlying.mint(address(portal), p.amount);
    bytes32[] memory frozenMessagePublicInputs =
      _frozenMessageEscapeDoorPublicInputs(p.recipient, p.amount, DEFAULT_SILOED_NULLIFIER);
    frozenMessageEscapeDoorVerifier.setExpected(proof, frozenMessagePublicInputs);
    bytes memory frozenMessageSig = _signTee(teePk, _frozenMessageEscapeDoorFinalDigest(p, DEFAULT_SILOED_NULLIFIER));
    _withdrawFrozenMessage(p, DEFAULT_SILOED_NULLIFIER, proof, frozenMessageSig);
    assertTrue(portal.$isForcedExitNullifierSpent(DEFAULT_SILOED_NULLIFIER));

    // Now try the unprocessed-message path with the same nullifier — should hit the shared guard.
    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    bytes memory sig = _signTee(
      teePk,
      _unprocessedMessageEscapeDoorFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    vm.expectRevert(
      abi.encodeWithSelector(TEEPortal.ForcedExitNullifierAlreadySpent.selector, DEFAULT_SILOED_NULLIFIER)
    );
    _withdrawUnprocessedMessage(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );
  }

  function test_GivenInboxCheckpointStillOpen_WhenWithdrawUnprocessedMessageIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-open-checkpoint")
    givenPortalIsFrozen
  {
    // The L1 inbox's still-in-progress checkpoint root can still move as other portals send
    // messages; the refund must require a closed checkpoint.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";

    uint256 checkpointNumber = (DEFAULT_MESSAGE_LEAF_INDEX / SUBTREE_SIZE) + Constants.INITIAL_CHECKPOINT_NUMBER;
    inbox.setInProgress(uint64(checkpointNumber)); // checkpointNumber == inProgress: open

    bytes32[] memory inboxSiblingPath = _defaultInboxSiblingPath();
    bytes memory sig = _signTee(
      teePk,
      _unprocessedMessageEscapeDoorFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    vm.expectRevert(abi.encodeWithSelector(TEEPortal.InboxCheckpointStillOpen.selector, checkpointNumber));
    _withdrawUnprocessedMessage(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );
  }

  function test_GivenVerifierRejectsProof_WhenWithdrawUnprocessedMessageIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-invalid-proof")
    givenPortalIsFrozen
  {
    // The portal marks the siloed nullifier spent BEFORE the verifier runs (defense-in-depth: even
    // if the verifier is buggy, a replay still hits the nullifier-guard). When the verifier then
    // rejects, the require() reverts the whole tx, including the nullifier write.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    unprocessedMessageEscapeDoorVerifier.setShouldVerify(false);

    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(
      teePk,
      _unprocessedMessageEscapeDoorFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    vm.expectRevert(TEEPortal.InvalidUnprocessedMessageEscapeDoorProof.selector);
    _withdrawUnprocessedMessage(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );

    assertFalse(portal.$isForcedExitNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenTeeSignerIsUnregistered_WhenWithdrawUnprocessedMessageIsCalled()
    external
    givenPortalIsInitialized
    givenPortalIsFrozen
  {
    // it should revert with UnregisteredTEE
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-unprocessed-unregistered");
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    bytes32[] memory publicInputs = _unprocessedMessageEscapeDoorPublicInputs(
      p.recipient, p.amount, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
    );
    unprocessedMessageEscapeDoorVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(
      unregisteredPk,
      _unprocessedMessageEscapeDoorFinalDigest(
        p, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
      )
    );

    vm.expectRevert(TEEPortal.UnregisteredTEE.selector);
    _withdrawUnprocessedMessage(
      p, DEFAULT_SILOED_NULLIFIER, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, inboxSiblingPath, proof, sig
    );
  }

  function test_GivenFrozenMessageDomain_WhenWithdrawUnprocessedMessageIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unprocessed-wrong-domain")
    givenPortalIsFrozen
  {
    // Cross-domain signature replay: a frozen-message signature must NOT validate for the
    // unprocessed-message path. The two domains pad with different `TEE_SIG_DOMAIN_*` bytes, so
    // ECDSA recovery against the unprocessed-message digest yields a junk address.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    (, bytes32[] memory inboxSiblingPath) = _primeInbox(DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX);
    bytes32[] memory publicInputs = _unprocessedMessageEscapeDoorPublicInputs(
      p.recipient, p.amount, DEFAULT_MESSAGE_HASH, DEFAULT_MESSAGE_LEAF_INDEX, DEFAULT_SILOED_NULLIFIER
    );
    unprocessedMessageEscapeDoorVerifier.setExpected(proof, publicInputs);

    bytes memory wrongDomainSig = _signTee(teePk, _frozenMessageEscapeDoorFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectRevert(TEEPortal.UnregisteredTEE.selector);
    _withdrawUnprocessedMessage(
      p,
      DEFAULT_SILOED_NULLIFIER,
      DEFAULT_MESSAGE_HASH,
      DEFAULT_MESSAGE_LEAF_INDEX,
      inboxSiblingPath,
      proof,
      wrongDomainSig
    );
  }
}
