// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {Caps} from "@core/Caps.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";

contract OxidePortalRefundFrozenDepositTest is OxidePortalBase {
  bytes32 internal constant DEFAULT_SILOED_NULLIFIER = bytes32(uint256(0xC1A1));

  function test_GivenPortalIsUninitialized_WhenRefundFrozenDepositIsCalled() external {
    // The Uninitialized guard fires before any other check.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig;

    vm.expectRevert(Errors.OxidePortal__Uninitialized.selector);
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenPortalIsNotFrozen_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unspent-not-frozen")
  {
    // The frozen-deposit escape is only available after freeze.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectRevert(Errors.OxidePortal__NotFrozen.selector);
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenValidFrozenDepositWithdrawal_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unspent")
    givenPortalIsFrozen
  {
    // it should verify the Noir proof against the frozen archive public inputs
    // it should mark the siloed nullifier as spent
    // it should release escrowed tokens
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs =
      _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, DEFAULT_SILOED_NULLIFIER);
    assertEq(publicInputs.length, OxideConstants.FROZEN_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT);
    assertEq(publicInputs[0], bytes32(block.chainid));
    assertEq(publicInputs[1], bytes32(portal.ROLLUP_VERSION()));
    assertEq(publicInputs[2], bytes32(uint256(uint160(address(portal)))));
    assertEq(publicInputs[3], portal.$freezeArchive());
    assertEq(publicInputs[4], bytes32(p.amount));
    assertEq(publicInputs[5], bytes32(p.processorTip));
    assertEq(publicInputs[6], bytes32(uint256(uint160(p.recipient))));
    assertEq(publicInputs[7], DEFAULT_SILOED_NULLIFIER);
    frozenDepositRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isRefundNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenAmountExceedsTxLimit_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unspent-over-cap")
    givenPortalIsFrozen
  {
    // it should revert before verifying the proof so a refund cannot exceed the per-tx cap
    WithdrawParams memory p = _defaultWithdrawParams();
    p.amount = OxideConstants.TX_AMOUNT_CAP + 1;
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, hex"c0ffee", sig);
  }

  function test_GivenPortalWasFrozenAfterRollupReplacement_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unspent-replaced-rollup")
    givenRollupIsNonCanonical
  {
    // it should allow frozen-deposit withdrawals against the permissionlessly-frozen archive
    vm.prank(USER);
    portal.freeze();

    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs =
      _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, DEFAULT_SILOED_NULLIFIER);
    frozenDepositRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isRefundNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenZeroNullifier_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unspent-zero")
    givenPortalIsFrozen
  {
    // The zero nullifier is the padding sentinel; it must never count as a real spend.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, bytes32(0)));

    vm.expectRevert(Errors.OxidePortal__ZeroRefundNullifier.selector);
    _refundFrozenDeposit(p, bytes32(0), proof, sig);
  }

  function test_GivenNullifierIsAlreadySpent_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unspent-replay")
    givenPortalIsFrozen
  {
    // it should revert on the second call against the same siloed nullifier
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs =
      _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, DEFAULT_SILOED_NULLIFIER);
    frozenDepositRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.OxidePortal__RefundNullifierAlreadySpent.selector, DEFAULT_SILOED_NULLIFIER)
    );
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function testFuzz_GivenRefundNullifierIsAlreadySpent_WhenRefundFrozenDepositIsCalled(bytes32 _nullifier)
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-nullifier-replay-fuzz")
    givenPortalIsFrozen
  {
    vm.assume(_nullifier != bytes32(0));
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, _nullifier);
    frozenDepositRefundVerifier.setExpected(proof, publicInputs);
    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, _nullifier));

    _refundFrozenDeposit(p, _nullifier, proof, sig);

    assertTrue(portal.$isRefundNullifierSpent(_nullifier));
    vm.expectRevert(abi.encodeWithSelector(Errors.OxidePortal__RefundNullifierAlreadySpent.selector, _nullifier));
    _refundFrozenDeposit(p, _nullifier, proof, sig);
  }

  function test_GivenVerifierRejectsProof_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unspent-invalid-proof")
    givenPortalIsFrozen
  {
    // The portal marks the nullifier spent BEFORE the verifier runs (defense-in-depth: even if
    // the verifier is buggy, a replay still hits the spent-nullifier guard). When the verifier
    // then rejects, the require() reverts the whole tx, including the nullifier write.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    frozenDepositRefundVerifier.setShouldVerify(false);

    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectRevert(Errors.OxidePortal__InvalidFrozenDepositRefundProof.selector);
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);

    assertFalse(portal.$isRefundNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenTeeSignerIsUnregistered_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenPortalIsFrozen
  {
    // it should revert with UnregisteredTEE
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-unspent-unregistered");
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs =
      _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, DEFAULT_SILOED_NULLIFIER);
    frozenDepositRefundVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(unregisteredPk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenFrozenNotesRefundDigest_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unspent-wrong-domain")
    givenPortalIsFrozen
  {
    // Cross-domain signature replay: a frozen-notes-refund signature must NOT validate for the
    // frozen-deposit-refund. The two domains pad with different `TEE_SIG_DOMAIN_*` bytes, so
    // ECDSA recovery against the frozen-deposit digest yields a junk address that isn't in
    // `$teeBindings`.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs =
      _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, DEFAULT_SILOED_NULLIFIER);
    frozenDepositRefundVerifier.setExpected(proof, publicInputs);

    // Construct a sig over the frozen-notes-refund digest, then submit it through the
    // frozen-deposit path. The portal must reject.
    bytes32[] memory pretendNullifiers = new bytes32[](1);
    pretendNullifiers[0] = DEFAULT_SILOED_NULLIFIER;
    bytes memory wrongDomainSig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, pretendNullifiers));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, wrongDomainSig);
  }

  function test_GivenWithdrawalSignature_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unspent-withdraw-domain")
    givenPortalIsFrozen
  {
    // Same idea as the frozen-notes-refund test for the normal withdrawal domain: a sig produced
    // for the `TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED` digest must not unlock the frozen-deposit path.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs =
      _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, DEFAULT_SILOED_NULLIFIER);
    frozenDepositRefundVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenAmountOrRecipientMutated_WhenRefundFrozenDepositIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-unspent-mutated-inputs")
    givenPortalIsFrozen
  {
    // The TEE signed (recipient, amount, siloedNullifier). If the caller changes amount on the
    // wire, ECDSA recovery against the mutated public inputs yields a junk address.
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    p.amount = p.amount + 1;
    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    _refundFrozenDeposit(p, DEFAULT_SILOED_NULLIFIER, proof, sig);
  }

  function test_GivenRefundFrozenDeposit_WhenCalledDirectly()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-dispatch-frozen-deposit")
    givenPortalIsFrozen
  {
    // it should refund the recipient against the frozen snapshot
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs =
      _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, DEFAULT_SILOED_NULLIFIER);
    frozenDepositRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    IOxidePortal.RefundFrozenDepositArgs memory args = IOxidePortal.RefundFrozenDepositArgs({
      recipient: p.recipient,
      amount: p.amount,
      processorTip: p.processorTip,
      siloedNullifier: DEFAULT_SILOED_NULLIFIER,
      proof: proof,
      teeSignature: sig
    });

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    portal.refundFrozenDeposit(args);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isRefundNullifierSpent(DEFAULT_SILOED_NULLIFIER));
  }

  function test_GivenTippedRefundFrozenDeposit_WhenCalledDirectly_ThenCallerReceivesTip()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-dispatch-frozen-deposit-tipped")
    givenPortalIsFrozen
  {
    // it should release `amount - processorTip` to the recipient and pay the caller
    WithdrawParams memory p = _defaultWithdrawParams();
    p.processorTip = 5 ether;
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs =
      _frozenDepositRefundPublicInputs(p.recipient, p.amount, p.processorTip, DEFAULT_SILOED_NULLIFIER);
    frozenDepositRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _frozenDepositRefundFinalDigest(p, DEFAULT_SILOED_NULLIFIER));

    IOxidePortal.RefundFrozenDepositArgs memory args = IOxidePortal.RefundFrozenDepositArgs({
      recipient: p.recipient,
      amount: p.amount,
      processorTip: p.processorTip,
      siloedNullifier: DEFAULT_SILOED_NULLIFIER,
      proof: proof,
      teeSignature: sig
    });

    uint256 expectedRecipientAmount = p.amount - p.processorTip;
    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, expectedRecipientAmount);

    uint256 callerBalanceBefore = underlying.balanceOf(address(this));
    portal.refundFrozenDeposit(args);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + expectedRecipientAmount);
    assertEq(underlying.balanceOf(address(this)), callerBalanceBefore + p.processorTip);
    assertEq(underlying.balanceOf(address(portal)), 0);
  }
}
