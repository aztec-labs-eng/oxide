// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {Caps} from "@core/Caps.sol";
import {Decoder} from "@core/lib/Decoder.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";

contract OxidePortalRefundFrozenNotesTest is OxidePortalBase {
  function test_GivenPortalIsNotFrozen_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-not-frozen")
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));

    vm.expectRevert(Errors.OxidePortal__NotFrozen.selector);
    _refundFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenValidFrozenNotesWithdrawal_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced")
    givenPortalIsFrozen
  {
    // it should verify the Noir proof against the frozen archive public inputs
    // it should mark the source nullifiers as spent
    // it should release escrowed tokens
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesRefundPublicInputs(p.recipient, p.amount, p.processorTip, nullifiers);
    assertEq(publicInputs.length, OxideConstants.FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT);
    assertEq(publicInputs[0], bytes32(block.chainid));
    assertEq(publicInputs[1], bytes32(portal.ROLLUP_VERSION()));
    assertEq(publicInputs[2], bytes32(uint256(uint160(address(portal)))));
    assertEq(publicInputs[3], portal.$l2Portal());
    assertEq(publicInputs[4], portal.$freezeArchive());
    assertEq(publicInputs[5], bytes32(p.amount));
    assertEq(publicInputs[6], bytes32(p.processorTip));
    assertEq(publicInputs[7], bytes32(uint256(uint160(p.recipient))));
    assertEq(publicInputs[8], nullifiers[0]);
    assertEq(publicInputs[9], nullifiers[1]);
    assertEq(publicInputs[10], bytes32(0));
    assertEq(publicInputs[OxideConstants.FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT - 1], bytes32(0));
    frozenNotesRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    _refundFrozenNotes(p, nullifiers, proof, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isRefundNullifierSpent(nullifiers[0]));
    assertTrue(portal.$isRefundNullifierSpent(nullifiers[1]));
    assertFalse(portal.$isRefundNullifierSpent(bytes32(0)));
  }

  function test_GivenAmountExceedsTxLimit_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-over-cap")
    givenPortalIsFrozen
  {
    // it should revert before verifying the proof so a refund cannot exceed the per-tx cap
    WithdrawParams memory p = _defaultWithdrawParams();
    p.amount = OxideConstants.TX_AMOUNT_CAP + 1;
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    bytes memory sig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));

    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    _refundFrozenNotes(p, nullifiers, hex"c0ffee", sig);
  }

  function test_GivenPortalWasFrozenAfterRollupReplacement_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-replaced-rollup")
    givenRollupIsNonCanonical
  {
    // it should allow frozen-note withdrawals against the frozen archive
    vm.prank(USER);
    portal.freeze();

    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesRefundPublicInputs(p.recipient, p.amount, p.processorTip, nullifiers);
    frozenNotesRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));

    _refundFrozenNotes(p, nullifiers, proof, sig);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isRefundNullifierSpent(nullifiers[0]));
    assertTrue(portal.$isRefundNullifierSpent(nullifiers[1]));
  }

  function test_GivenNoNullifiers_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-empty")
    givenPortalIsFrozen
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = new bytes32[](0);
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));

    vm.expectRevert(Errors.OxidePortal__EmptyFrozenNotesRefundNullifiers.selector);
    _refundFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenTooManyNullifiers_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-too-many")
    givenPortalIsFrozen
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = new bytes32[](OxideConstants.MAX_FROZEN_NOTES_PER_REFUND + 1);
    bytes memory proof = hex"c0ffee";
    bytes memory sig;

    vm.expectRevert(
      abi.encodeWithSelector(Errors.OxidePortal__TooManyFrozenNotesRefundNullifiers.selector, nullifiers.length)
    );
    _refundFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenZeroNullifier_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-zero")
    givenPortalIsFrozen
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    nullifiers[1] = bytes32(0);
    bytes memory proof = hex"c0ffee";
    bytes memory sig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));

    vm.expectRevert(Errors.OxidePortal__ZeroRefundNullifier.selector);
    _refundFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenDuplicateNullifier_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-duplicate")
    givenPortalIsFrozen
  {
    // it should revert before proof verification
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    nullifiers[1] = nullifiers[0];
    bytes memory proof = hex"c0ffee";
    bytes memory sig;

    vm.expectRevert(abi.encodeWithSelector(Errors.OxidePortal__RefundNullifierAlreadySpent.selector, nullifiers[0]));
    _refundFrozenNotes(p, nullifiers, proof, sig);

    assertFalse(portal.$isRefundNullifierSpent(nullifiers[0]));
  }

  function test_GivenVerifierRejectsProof_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-invalid-proof")
    givenPortalIsFrozen
  {
    // it should revert without marking nullifiers
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    bytes memory proof = hex"c0ffee";
    frozenNotesRefundVerifier.setShouldVerify(false);

    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));

    vm.expectRevert(Errors.OxidePortal__InvalidFrozenNotesRefundProof.selector);
    _refundFrozenNotes(p, nullifiers, proof, sig);

    assertFalse(portal.$isRefundNullifierSpent(nullifiers[0]));
  }

  function test_GivenTeeSignatureIsInvalid_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenPortalIsFrozen
  {
    // it should revert
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-forced-unregistered");
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesRefundPublicInputs(p.recipient, p.amount, p.processorTip, nullifiers);
    frozenNotesRefundVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(unregisteredPk, _frozenNotesRefundFinalDigest(p, nullifiers));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    _refundFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenWithdrawalSignature_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-wrong-domain")
    givenPortalIsFrozen
  {
    // it should reject signatures from the normal withdrawal finalization domain
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesRefundPublicInputs(p.recipient, p.amount, p.processorTip, nullifiers);
    frozenNotesRefundVerifier.setExpected(proof, publicInputs);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__UnregisteredTEE.selector);
    _refundFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenNullifierIsAlreadySpent_WhenRefundFrozenNotesIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-forced-replay")
    givenPortalIsFrozen
  {
    // it should revert
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesRefundPublicInputs(p.recipient, p.amount, p.processorTip, nullifiers);
    frozenNotesRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount * 2);
    bytes memory sig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));
    _refundFrozenNotes(p, nullifiers, proof, sig);

    vm.expectRevert(abi.encodeWithSelector(Errors.OxidePortal__RefundNullifierAlreadySpent.selector, nullifiers[0]));
    _refundFrozenNotes(p, nullifiers, proof, sig);
  }

  function test_GivenPoolDispatchesRefundFrozenNotes_WhenProcessWithdrawalIsCalled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-dispatch-frozen-notes")
    givenPortalIsFrozen
  {
    // it should route the operation through the Pool dispatcher and return a context anchored
    // to the freeze snapshot with a zero processor tip
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesRefundPublicInputs(p.recipient, p.amount, p.processorTip, nullifiers);
    frozenNotesRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));

    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundFrozenNotes.selector,
      abi.encode(
        IOxidePortal.RefundFrozenNotesArgs({
          recipient: p.recipient,
          amount: p.amount,
          processorTip: p.processorTip,
          nullifiers: nullifiers,
          proof: proof,
          teeSignature: sig
        })
      )
    );

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    vm.prank(address(pool));
    ITippedPortal.RewardContext memory ctx = portal.processWithdrawal(processData);

    assertEq(ctx.operationSelector, IOxidePortal.refundFrozenNotes.selector);
    assertEq(ctx.epochNumber, portal.$freezeEpochNumber());
    assertEq(ctx.checkpointNumber, portal.$freezeCheckpointNumber());
    assertEq(ctx.messageLeafIndex, 0);
    assertEq(ctx.tip, 0);

    assertEq(underlying.balanceOf(p.recipient), userBalanceBefore + p.amount);
    assertTrue(portal.$isRefundNullifierSpent(nullifiers[0]));
    assertTrue(portal.$isRefundNullifierSpent(nullifiers[1]));
  }

  function test_GivenPoolDispatchesTippedRefundFrozenNotes_ThenRecipientReceivesNetOfTip()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-dispatch-frozen-notes-tipped")
    givenPortalIsFrozen
  {
    // it should release `amount - processorTip` to the recipient and retain the tip in escrow
    WithdrawParams memory p = _defaultWithdrawParams();
    p.processorTip = 5 ether;
    bytes32[] memory nullifiers = _defaultFrozenNotesRefundNullifiers();
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesRefundPublicInputs(p.recipient, p.amount, p.processorTip, nullifiers);
    frozenNotesRefundVerifier.setExpected(proof, publicInputs);

    underlying.mint(address(portal), p.amount);
    uint256 userBalanceBefore = underlying.balanceOf(p.recipient);
    uint256 portalBalanceBefore = underlying.balanceOf(address(portal));
    bytes memory sig = _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));

    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundFrozenNotes.selector,
      abi.encode(
        IOxidePortal.RefundFrozenNotesArgs({
          recipient: p.recipient,
          amount: p.amount,
          processorTip: p.processorTip,
          nullifiers: nullifiers,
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

  function _defaultFrozenNotesRefundNullifiers() internal pure returns (bytes32[] memory nullifiers) {
    nullifiers = new bytes32[](2);
    nullifiers[0] = bytes32(uint256(0xA));
    nullifiers[1] = bytes32(uint256(0xB));
  }
}
