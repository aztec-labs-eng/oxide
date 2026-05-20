// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TEEPortal} from "@oxide/TEEPortal.sol";
import {TEEPortalBase} from "@test/oxide/TEEPortalBase.t.sol";

contract TEEPortalWithdrawFrozenNotesTest is TEEPortalBase {
  function test_GivenPortalIsNotFrozen_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-not-frozen")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesEscapeDoorNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _frozenNotesEscapeDoorFinalDigest(p, nullifiers));

    vm.expectRevert(TEEPortal.NotFrozen.selector);
    _withdrawFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenValidFrozenNotesWithdrawal_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced")
    givenPortalIsFrozen
  {
    // it should verify the Noir proof against the frozen archive public inputs
    // it should mark the source nullifiers as spent
    // it should release escrowed tokens
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesEscapeDoorNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesEscapeDoorPublicInputs(p.recipient, p.amount, nullifiers);
    assertEq(publicInputs.length, FROZEN_NOTES_ESCAPE_DOOR_PUBLIC_INPUT_COUNT);
    assertEq(publicInputs[0], bytes32(block.chainid));
    assertEq(publicInputs[1], bytes32(portal.ROLLUP_VERSION()));
    assertEq(publicInputs[2], portal.$l2Bridge());
    assertEq(publicInputs[3], portal.$freezeArchive());
    assertEq(publicInputs[4], bytes32(p.amount));
    assertEq(publicInputs[5], bytes32(uint256(uint160(p.recipient))));
    assertEq(publicInputs[6], nullifiers[0]);
    assertEq(publicInputs[7], nullifiers[1]);
    assertEq(publicInputs[8], bytes32(0));
    assertEq(publicInputs[FROZEN_NOTES_ESCAPE_DOOR_PUBLIC_INPUT_COUNT - 1], bytes32(0));
    frozenNotesEscapeDoorVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _frozenNotesEscapeDoorFinalDigest(p, nullifiers));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    _withdrawFrozenNotes(p, nullifiers, proof, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isForcedExitNullifierSpent(nullifiers[0]));
    assertTrue(portal.$isForcedExitNullifierSpent(nullifiers[1]));
    assertFalse(portal.$isForcedExitNullifierSpent(bytes32(0)));
  }

  function test_GivenPortalWasFrozenAfterRollupReplacement_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-replaced-rollup")
    givenRollupIsNonCanonical
  {
    // it should allow frozen-note withdrawals against the frozen archive
    vm.prank(USER);
    portal.freeze(DEFAULT_FREEZE_BLOCK_NUMBER);

    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesEscapeDoorNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesEscapeDoorPublicInputs(p.recipient, p.amount, nullifiers);
    frozenNotesEscapeDoorVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _frozenNotesEscapeDoorFinalDigest(p, nullifiers));

    _withdrawFrozenNotes(p, nullifiers, proof, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isForcedExitNullifierSpent(nullifiers[0]));
    assertTrue(portal.$isForcedExitNullifierSpent(nullifiers[1]));
  }

  function test_GivenNoNullifiers_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-empty")
    givenPortalIsFrozen
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = new bytes32[](0);
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _frozenNotesEscapeDoorFinalDigest(p, nullifiers));

    vm.expectRevert(TEEPortal.EmptyFrozenNotesEscapeDoorNullifiers.selector);
    _withdrawFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenTooManyNullifiers_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-too-many")
    givenPortalIsFrozen
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = new bytes32[](FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT + 1);
    bytes memory proof = hex"c0ffee";
    bytes memory sig;

    vm.expectRevert(
      abi.encodeWithSelector(TEEPortal.TooManyFrozenNotesEscapeDoorNullifiers.selector, nullifiers.length)
    );
    _withdrawFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenZeroNullifier_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-zero")
    givenPortalIsFrozen
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesEscapeDoorNullifiers();
    nullifiers[1] = bytes32(0);
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _frozenNotesEscapeDoorFinalDigest(p, nullifiers));

    vm.expectRevert(TEEPortal.ZeroForcedExitNullifier.selector);
    _withdrawFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenDuplicateNullifier_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-duplicate")
    givenPortalIsFrozen
  {
    // it should revert before proof verification
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesEscapeDoorNullifiers();
    nullifiers[1] = nullifiers[0];
    bytes memory proof = hex"c0ffee";
    bytes memory sig;

    vm.expectRevert(abi.encodeWithSelector(TEEPortal.ForcedExitNullifierAlreadySpent.selector, nullifiers[0]));
    _withdrawFrozenNotes(p, nullifiers, proof, sig);

    assertFalse(portal.$isForcedExitNullifierSpent(nullifiers[0]));
  }

  function test_GivenVerifierRejectsProof_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-invalid-proof")
    givenPortalIsFrozen
  {
    // it should revert without marking nullifiers
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesEscapeDoorNullifiers();
    bytes memory proof = hex"c0ffee";
    frozenNotesEscapeDoorVerifier.setShouldVerify(false);

    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _frozenNotesEscapeDoorFinalDigest(p, nullifiers));

    vm.expectRevert(TEEPortal.InvalidFrozenNotesEscapeDoorProof.selector);
    _withdrawFrozenNotes(p, nullifiers, proof, sig);

    assertFalse(portal.$isForcedExitNullifierSpent(nullifiers[0]));
  }

  function test_GivenTeeSignatureIsInvalid_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenPortalIsFrozen
  {
    // it should revert
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-forced-unregistered");
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesEscapeDoorNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesEscapeDoorPublicInputs(p.recipient, p.amount, nullifiers);
    frozenNotesEscapeDoorVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(unregisteredPk, _frozenNotesEscapeDoorFinalDigest(p, nullifiers));

    vm.expectRevert(TEEPortal.UnregisteredTEE.selector);
    _withdrawFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenTeePcr0IsRevoked_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-revoked")
    givenPortalIsFrozen
  {
    // The signer is registered AND the signature is valid, but the owner has revoked the PCR0
    // the binding was minted under. The portal must reject with `DisabledTEE` (distinct from
    // `UnregisteredTEE`) so off-chain callers can tell "we killed this enclave image" apart from
    // "you signed with the wrong key".
    vm.prank(OWNER);
    portal.setApprovedTeePcr0(keccak256(TEST_TEE_PCR0), false);

    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesEscapeDoorNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesEscapeDoorPublicInputs(p.recipient, p.amount, nullifiers);
    frozenNotesEscapeDoorVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(teePk, _frozenNotesEscapeDoorFinalDigest(p, nullifiers));

    vm.expectRevert(TEEPortal.DisabledTEE.selector);
    _withdrawFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenWithdrawalSignature_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-wrong-domain")
    givenPortalIsFrozen
  {
    // it should reject signatures from the normal withdrawal finalization domain
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesEscapeDoorNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesEscapeDoorPublicInputs(p.recipient, p.amount, nullifiers);
    frozenNotesEscapeDoorVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(TEEPortal.UnregisteredTEE.selector);
    _withdrawFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenNullifierIsAlreadySpent_WhenWithdrawFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-replay")
    givenPortalIsFrozen
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesEscapeDoorNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesEscapeDoorPublicInputs(p.recipient, p.amount, nullifiers);
    frozenNotesEscapeDoorVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(teePk, _frozenNotesEscapeDoorFinalDigest(p, nullifiers));
    _withdrawFrozenNotes(p, nullifiers, proof, sig);

    vm.expectRevert(abi.encodeWithSelector(TEEPortal.ForcedExitNullifierAlreadySpent.selector, nullifiers[0]));
    _withdrawFrozenNotes(p, nullifiers, proof, sig);
  }

  function _defaultFrozenNotesEscapeDoorNullifiers() internal pure returns (bytes32[] memory nullifiers) {
    nullifiers = new bytes32[](2);
    nullifiers[0] = bytes32(uint256(0xA));
    nullifiers[1] = bytes32(uint256(0xB));
  }
}
