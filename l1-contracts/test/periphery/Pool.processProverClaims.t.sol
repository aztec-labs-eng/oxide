// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";

import {ProverClaimBase} from "@test/periphery/ProverClaimBase.t.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";
import {Errors as PeripheryErrors} from "@periphery/Errors.sol";

/// @notice Coverage for `Pool.processProverClaims`. Each test stages a claim through `ProverClaimBase` and
///         submits it through the Pool, then checks that the right tip is released (or the right revert).
contract PoolProcessProverClaimsTest is ProverClaimBase {
  function test_GivenValidClaim_WhenProcessProverClaims_ThenProverTipIsReleased()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-claim")
  {
    // Single prover, single message: full prover tip ships out of the Portal's escrow.
    uint256 proverTip = 4 ether;
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(proverTip, 0x1);
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);

    assertEq(underlying.balanceOf(PROVER), proverTip);
    assertEq(underlying.balanceOf(address(portal)), 0);

    // Claim slot is now marked; any further claim on the same leaf is locked out.
    uint256 leafId = (1 << claim.path.length) + claim.subsidyContext.messageLeafIndex;
    assertTrue(pool.$claimed(address(portal), CLAIM_EPOCH, leafId));
  }

  function test_GivenConfiguredSubsidy_WhenProcessProverClaims_ThenFlatSubsidySettlesOnTopOfTip()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-subsidy")
  {
    uint256 proverTip = 4 ether;
    uint256 subsidyPerClaim = 0.05 ether;
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(proverTip, 0x1);
    underlying.mint(address(portal), proverTip);
    underlying.mint(address(withdrawalSubsidyManager), 1 ether);

    vm.prank(OWNER);
    WithdrawalSubsidyManager(address(withdrawalSubsidyManager))
      .setPricing(
        WithdrawalSubsidyManager.Pricing({
          withdrawalSubsidyStartPriceWei: 0,
          refundSubsidyStartPriceWei: 0,
          maxSubsidyPerWithdrawal: 0,
          maxSubsidyPerRefund: 0,
          subsidyPerProverClaim: subsidyPerClaim
        })
      );

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;
    uint256 managerBefore = underlying.balanceOf(address(withdrawalSubsidyManager));

    vm.prank(PROVER);
    uint256 totalSubsidy = pool.processProverClaims(portal, withdrawalSubsidyManager, batch);

    assertEq(totalSubsidy, subsidyPerClaim, "the flat per-claim subsidy is quoted for the one claim");
    assertEq(underlying.balanceOf(PROVER), proverTip + subsidyPerClaim, "prover nets the tip plus the subsidy");
    assertEq(managerBefore - underlying.balanceOf(address(withdrawalSubsidyManager)), subsidyPerClaim);
  }

  function test_GivenNonProverCaller_WhenProcessProverClaims_ThenNothingConsumedAndProverStillCollects()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-relay")
  {
    // Rewards ship to `msg.sender`, so only the eligible prover can consume its claims.
    uint256 proverTip = 3 ether;
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(proverTip, 0x100);
    underlying.mint(address(portal), proverTip);

    address relayer = address(0xC0DE);
    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;
    uint256 leafId = (1 << claim.path.length) + claim.subsidyContext.messageLeafIndex;

    vm.expectRevert(
      abi.encodeWithSelector(PeripheryErrors.ProverClaim__NotFirstProver.selector, CHECKPOINT_NUMBER, PROVER)
    );
    vm.prank(relayer);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
    assertFalse(pool.$claimed(address(portal), CLAIM_EPOCH, leafId));

    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);

    assertEq(underlying.balanceOf(PROVER), proverTip);
    assertEq(underlying.balanceOf(relayer), 0);
    assertTrue(pool.$claimed(address(portal), CLAIM_EPOCH, leafId));
  }

  function test_GivenSameProverClaimsTwice_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-double-claim")
  {
    // Replaying the same claim hits the Portal's per-`withdrawalId` spent set before the
    // ProverClaimLib per-leaf `ClaimAlreadyTracked` check — the TEE signature commits to a
    // specific `withdrawalId`, so a second submission with the same args has the same id and is
    // rejected up front.
    uint256 proverTip = 2 ether;
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(proverTip, 0x2);
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);

    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.OxidePortal__WithdrawalProverClaimAlreadyMade.selector, WITHDRAWAL_ID)
    );
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenNonCapturedProver_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-no-submit")
  {
    // Call from an address that isn't the captured first prover for the message's checkpoint.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x4);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    address rando = address(0xDEAD);
    vm.expectRevert(
      abi.encodeWithSelector(PeripheryErrors.ProverClaim__NotFirstProver.selector, CHECKPOINT_NUMBER, PROVER)
    );
    vm.prank(rando);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenProofCheckpointOutsideEpoch_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-length-too-big")
  {
    // A proof length that carries the claimed proof checkpoint outside the message epoch is
    // malformed. The verifier rejects it by checking the computed proof checkpoint's epoch.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xD1);
    uint256 badLength = Constants.MAX_CHECKPOINTS_PER_EPOCH + 1;
    claim.proofLength = badLength;
    uint256 proofCheckpointNumber = CHECKPOINT_NUMBER + badLength - PROOF_LENGTH;
    // The checkpoint exists and its log is readable; it just belongs to a later epoch than the claim.
    rollup.setCheckpoint(proofCheckpointNumber, bytes32(0), CLAIM_EPOCH + 1);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        PeripheryErrors.ProverClaim__ProofCheckpointNotInEpoch.selector, proofCheckpointNumber, CLAIM_EPOCH
      )
    );
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenProofLengthBelowMessageCheckpoint_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-length-below")
  {
    // The message sits at 1-indexed position 3 within its epoch; a proof of length 2 covers only
    // checkpoints 1..2 and therefore can't include the message. The check rejects the claim.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xD2);
    uint256 shortLength = CHECKPOINT_INDEX_IN_EPOCH; // 1-indexed position is CHECKPOINT_INDEX_IN_EPOCH + 1
    claim.proofLength = shortLength;

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        PeripheryErrors.ProverClaim__ProofLengthBelowMessageCheckpoint.selector,
        shortLength,
        CHECKPOINT_INDEX_IN_EPOCH + 1
      )
    );
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenOutboxPathTooShort_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-path-too-short")
  {
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xD3);
    claim.path = new bytes32[](ProverClaimLib.EPOCH_OUT_HASH_TREE_HEIGHT - 1);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        PeripheryErrors.ProverClaim__PathTooShort.selector, claim.path.length, ProverClaimLib.EPOCH_OUT_HASH_TREE_HEIGHT
      )
    );
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenUnprovenEpoch_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-unproven")
  {
    // No outbox root inserted for the claim's epoch → nothing to anchor membership against.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x5);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, bytes32(0));

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(abi.encodeWithSelector(PeripheryErrors.ProverClaim__UnprovenEpoch.selector, CLAIM_EPOCH));
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenRootOnlyAtOtherDepth_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-wrong-depth")
  {
    // The claim's membership root lives at the claimed proof's own slot (`proofLength`). Move it
    // to the neighbouring depth: the lookup targets the exact slot, so the claim finds no root.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x5);
    bytes32 root = outbox.getRootData(Epoch.wrap(CLAIM_EPOCH), PROOF_LENGTH);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, bytes32(0));
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH + 1, root);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(abi.encodeWithSelector(PeripheryErrors.ProverClaim__UnprovenEpoch.selector, CLAIM_EPOCH));
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenProofLongerThanMessagePosition_WhenProcessProverClaims_ThenProverCollects()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-longer-proof")
  {
    // The claimed proof extends two checkpoints past the message's own (covers positions 1..5,
    // message at 3) and no proof ever landed at the message's own prefix. The membership root
    // lives at the slot the claimed proof wrote, and the claim verifies against it.
    uint256 proverTip = 2 ether;
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(proverTip, 0xE1);
    uint256 longerLength = PROOF_LENGTH + 2;
    bytes32 root = outbox.getRootData(Epoch.wrap(CLAIM_EPOCH), PROOF_LENGTH);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, bytes32(0));
    outbox.setRoot(CLAIM_EPOCH, longerLength, root);
    rollup.setHasSubmitted(CLAIM_EPOCH, longerLength, PROVER, true);
    // The longer proof's end checkpoint must still sit inside the claim epoch.
    rollup.setCheckpoint(CHECKPOINT_NUMBER + 2, bytes32(0), CLAIM_EPOCH);
    claim.proofLength = longerLength;
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);

    assertEq(underlying.balanceOf(PROVER), proverTip);
  }

  function test_GivenMembershipFails_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-bad-path")
  {
    // Corrupt the prover-supplied sibling path: the Portal's TEE-signature check still passes
    // (content is untouched), but the Pool's outbox membership reconstruction lands at a
    // different root.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x6);
    claim.path[0] = bytes32(uint256(0xDEADBEEF));

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenCheckpointEpochMismatch_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-ckpt-mismatch")
  {
    // Remap the first checkpoint of the claim's epoch to a different epoch — the binding check
    // catches the prover-supplied `checkpointNumber` being inconsistent with `epochNumber`.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x7);
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH + 5);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        PeripheryErrors.ProverClaim__CheckpointEpochMismatch.selector, CHECKPOINT_NUMBER, CLAIM_EPOCH
      )
    );
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenCheckpointNotAtBoundary_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-ckpt-boundary")
  {
    // Push the predecessor of `firstCheckpointInEpoch` into the same epoch → the candidate isn't
    // actually the first checkpoint of `CLAIM_EPOCH`, so the binding fails.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x8);
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        PeripheryErrors.ProverClaim__CheckpointNotEpochBoundary.selector, CHECKPOINT_NUMBER, CLAIM_EPOCH
      )
    );
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenWrongRecipient_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-wrong-recipient")
  {
    // Build a sibling Pool with this portal *unregistered* → the registration gate fires first.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x9);
    Pool fresh = new Pool(IRollup(address(rollup)), OWNER, address(registrationController), sipaFactory);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(PeripheryErrors.Pool__PortalNotRegistered.selector);
    vm.prank(PROVER);
    fresh.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenSubsidyContextTipMismatch_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-context-mismatch-tip")
  {
    // The prover claims a higher prover tip than the message content actually commits to. The
    // Subsidy-manager precheck passes (it trusts the subsidyContext blindly), but once the Portal
    // returns the real `proverTip` the Pool's context-match check fires.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xB);
    claim.subsidyContext.tip = 2 ether;
    underlying.mint(address(portal), 1 ether);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(PeripheryErrors.Pool__ContextMismatch.selector);
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  function test_GivenSubsidyContextSelectorMismatch_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-context-mismatch-selector")
  {
    // The prover passes a non-canonical selector. The Portal only ever reports
    // `withdraw.selector` for prover claims, so the context-match check rejects.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xC);
    claim.subsidyContext.operationSelector = IOxidePortal.refundFrozenNotes.selector;
    underlying.mint(address(portal), 1 ether);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(PeripheryErrors.Pool__ContextMismatch.selector);
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  /// @dev The rollup keeps a checkpoint's log in a circular buffer. `assertFirstCheckpointInEpoch` reads the
  ///      checkpoint before the epoch's first, so that predecessor decides how long a claim stays submittable:
  ///      it works while `pending < (firstCheckpointInEpoch - 1) + ROUNDABOUT_SIZE`.
  uint256 internal constant OLDEST_READ_CHECKPOINT = FIRST_CHECKPOINT_IN_EPOCH - 1;

  function test_GivenPendingAtTheEdgeOfTheWindow_WhenProcessProverClaims_ThenStillClaims()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-claim-edge")
  {
    uint256 proverTip = 4 ether;
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(proverTip, 0x1);
    underlying.mint(address(portal), proverTip);

    // The last pending tip that still keeps the epoch-boundary checkpoint's log readable.
    rollup.setPendingCheckpointNumber(OLDEST_READ_CHECKPOINT + rollup.ROUNDABOUT_SIZE() - 1);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);

    assertEq(underlying.balanceOf(PROVER), proverTip, "the last claimable checkpoint still pays");
  }

  function test_GivenPendingPastTheWindow_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-claim-expired")
  {
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(4 ether, 0x1);
    underlying.mint(address(portal), 4 ether);

    // One past the edge: the epoch-boundary checkpoint has been overwritten, so the claim can never land again.
    uint256 upperLimit = OLDEST_READ_CHECKPOINT + rollup.ROUNDABOUT_SIZE();
    rollup.setPendingCheckpointNumber(upperLimit);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.Rollup__UnavailableTempCheckpointLog.selector, OLDEST_READ_CHECKPOINT, upperLimit, upperLimit
      )
    );
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }
}
