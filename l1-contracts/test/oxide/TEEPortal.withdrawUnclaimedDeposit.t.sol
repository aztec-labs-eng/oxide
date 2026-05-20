// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TEEPortal} from "@oxide/TEEPortal.sol";
import {TEEPortalBase} from "@test/oxide/TEEPortalBase.t.sol";

contract TEEPortalWithdrawUnclaimedDepositTest is TEEPortalBase {
  bytes32 internal constant DEFAULT_SILOED_NULLIFIER = bytes32(uint256(0xC1A1));

  function test_GivenPortalIsUninitialized_WhenWithdrawUnclaimedDepositIsCalled() external {
    // The Uninitialized guard fires before any other check.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig;

    vm.expectRevert(TEEPortal.Uninitialized.selector);
    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenPortalIsNotFrozen_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unclaimed-not-frozen")
  {
    // The unclaimed-deposit escape is only available after freeze.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _unclaimedDepositExitFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectRevert(TEEPortal.NotFrozen.selector);
    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenValidUnclaimedDepositWithdrawal_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unclaimed")
    givenPortalIsFrozen
  {
    // it should verify the Noir proof against the frozen archive public inputs
    // it should mark the siloed nullifier as spent
    // it should release escrowed tokens
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _unclaimedDepositExitPublicInputs(p.recipient, p.amount, DEFAULT_SILOED_NULLIFIER);
    assertEq(publicInputs.length, portal.UNCLAIMED_DEPOSIT_EXIT_PUBLIC_INPUT_COUNT());
    assertEq(publicInputs[0], bytes32(block.chainid));
    assertEq(publicInputs[1], bytes32(portal.ROLLUP_VERSION()));
    assertEq(publicInputs[2], portal.$l2Bridge());
    assertEq(publicInputs[3], portal.$freezeArchive());
    assertEq(publicInputs[4], bytes32(p.amount));
    assertEq(publicInputs[5], bytes32(uint256(uint160(p.recipient))));
    assertEq(publicInputs[6], DEFAULT_SILOED_NULLIFIER);
    unclaimedDepositExitVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _unclaimedDepositExitFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isForcedExitNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenPortalWasFrozenAfterRollupReplacement_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unclaimed-replaced-rollup")
    givenRollupIsNonCanonical
  {
    // it should allow unclaimed-deposit withdrawals against the permissionlessly-frozen archive
    vm.prank(USER);
    portal.freeze();

    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _unclaimedDepositExitPublicInputs(p.recipient, p.amount, DEFAULT_SILOED_NULLIFIER);
    unclaimedDepositExitVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _unclaimedDepositExitFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isForcedExitNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenZeroNullifier_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unclaimed-zero")
    givenPortalIsFrozen
  {
    // The zero nullifier is the padding sentinel; it must never count as a real spend.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _unclaimedDepositExitFinalDigest(p, bytes32(0)));

    vm.expectRevert(TEEPortal.ZeroForcedExitNullifier.selector);
    _withdrawUnclaimedDeposit(p, bytes32(0), proof, sig);
  }

  function test_GivenNullifierIsAlreadySpent_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unclaimed-replay")
    givenPortalIsFrozen
  {
    // it should revert on the second call against the same siloed nullifier
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _unclaimedDepositExitPublicInputs(p.recipient, p.amount, DEFAULT_SILOED_NULLIFIER);
    unclaimedDepositExitVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(teePk, _unclaimedDepositExitFinalDigest(p, DEFAULT_SILOED_NULLIFIER));
    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);

    vm.expectRevert(
      abi.encodeWithSelector(TEEPortal.ForcedExitNullifierAlreadySpent.selector, DEFAULT_SILOED_NULLIFIER)
    );
    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenVerifierRejectsProof_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unclaimed-invalid-proof")
    givenPortalIsFrozen
  {
    // The portal marks the nullifier spent BEFORE the verifier runs (defense-in-depth: even if
    // the verifier is buggy, a replay still hits the spent-nullifier guard). When the verifier
    // then rejects, the require() reverts the whole tx, including the nullifier write.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    unclaimedDepositExitVerifier.setShouldVerify(false);

    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _unclaimedDepositExitFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectRevert(TEEPortal.InvalidUnclaimedDepositExitProof.selector);
    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);

    assertFalse(portal.$isForcedExitNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenTeeSignerIsUnregistered_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenPortalIsFrozen
  {
    // it should revert with UnregisteredTEE
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-unclaimed-unregistered");
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _unclaimedDepositExitPublicInputs(p.recipient, p.amount, DEFAULT_SILOED_NULLIFIER);
    unclaimedDepositExitVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(unregisteredPk, _unclaimedDepositExitFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectRevert(TEEPortal.UnregisteredTEE.selector);
    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenTeePcr0IsRevoked_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unclaimed-revoked")
    givenPortalIsFrozen
  {
    // The signer is registered AND the signature is valid, but the owner has revoked the PCR0
    // the binding was minted under. The portal must reject with `DisabledTEE` so off-chain
    // callers can tell "we killed this enclave image" apart from "you signed with the wrong key".
    vm.prank(OWNER);
    portal.setApprovedTeePcr0(keccak256(TEST_TEE_PCR0), false);

    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _unclaimedDepositExitPublicInputs(p.recipient, p.amount, DEFAULT_SILOED_NULLIFIER);
    unclaimedDepositExitVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(teePk, _unclaimedDepositExitFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectRevert(TEEPortal.DisabledTEE.selector);
    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenFrozenNotesExitDigest_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unclaimed-wrong-domain")
    givenPortalIsFrozen
  {
    // Cross-domain signature replay: a frozen-notes-exit signature must NOT validate for the
    // unclaimed-deposit-exit. The two domains pad with different `TEE_SIG_DOMAIN_*` bytes, so
    // ECDSA recovery against the unclaimed-deposit digest yields a junk address that isn't in
    // `$teeBindings`.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _unclaimedDepositExitPublicInputs(p.recipient, p.amount, DEFAULT_SILOED_NULLIFIER);
    unclaimedDepositExitVerifier.setExpected(proof, publicInputs);

    // Construct a sig over the frozen-notes-exit digest, then submit it through the
    // unclaimed-deposit path. The portal must reject.
    bytes32[] memory pretendNullifiers = new bytes32[](1);
    pretendNullifiers[0] = DEFAULT_SILOED_NULLIFIER;
    bytes memory wrongDomainSig = _signTee(teePk, _frozenNotesExitFinalDigest(p, pretendNullifiers));

    vm.expectRevert(TEEPortal.UnregisteredTEE.selector);
    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, wrongDomainSig);
  }

  function test_GivenWithdrawalSignature_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unclaimed-withdraw-domain")
    givenPortalIsFrozen
  {
    // Same idea as the frozen-notes-exit test for the normal withdrawal domain: a sig produced
    // for the `TEE_SIG_DOMAIN_EXIT_FINALIZED` digest must not unlock the unclaimed-deposit path.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _unclaimedDepositExitPublicInputs(p.recipient, p.amount, DEFAULT_SILOED_NULLIFIER);
    unclaimedDepositExitVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(TEEPortal.UnregisteredTEE.selector);
    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenAmountOrRecipientMutated_WhenWithdrawUnclaimedDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unclaimed-mutated-inputs")
    givenPortalIsFrozen
  {
    // The TEE signed (recipient, amount, siloedNullifier). If the caller changes amount on the
    // wire, ECDSA recovery against the mutated public inputs yields a junk address.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _unclaimedDepositExitFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    p.amount = p.amount + 1;
    vm.expectRevert(TEEPortal.UnregisteredTEE.selector);
    _withdrawUnclaimedDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }
}
