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

contract PoolProcessProverClaimsTest is ProverClaimBase {
  function test_GivenValidClaim_WhenProcessProverClaims_ThenProverTipIsReleased()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-claim")
  {
    uint256 proverTip = 4 ether;
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(proverTip, 0x1);
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);

    assertEq(underlying.balanceOf(PROVER), proverTip);
    assertEq(underlying.balanceOf(address(portal)), 0);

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
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xD1);
    uint256 badLength = Constants.MAX_CHECKPOINTS_PER_EPOCH + 1;
    claim.proofLength = badLength;
    uint256 proofCheckpointNumber = CHECKPOINT_NUMBER + badLength - PROOF_LENGTH;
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
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xD2);
    uint256 shortLength = CHECKPOINT_INDEX_IN_EPOCH;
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
    uint256 proverTip = 2 ether;
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(proverTip, 0xE1);
    uint256 longerLength = PROOF_LENGTH + 2;
    bytes32 root = outbox.getRootData(Epoch.wrap(CLAIM_EPOCH), PROOF_LENGTH);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, bytes32(0));
    outbox.setRoot(CLAIM_EPOCH, longerLength, root);
    rollup.setHasSubmitted(CLAIM_EPOCH, longerLength, PROVER, true);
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
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x9);
    Pool fresh = new Pool(IRollup(address(rollup)), OWNER, address(nameRegistry));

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
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xC);
    claim.subsidyContext.operationSelector = IOxidePortal.refundFrozenNotes.selector;
    underlying.mint(address(portal), 1 ether);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(PeripheryErrors.Pool__ContextMismatch.selector);
    vm.prank(PROVER);
    pool.processProverClaims(portal, withdrawalSubsidyManager, batch);
  }

  uint256 internal constant OLDEST_READ_CHECKPOINT = FIRST_CHECKPOINT_IN_EPOCH - 1;

  function test_GivenPendingAtTheEdgeOfTheWindow_WhenProcessProverClaims_ThenStillClaims()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-claim-edge")
  {
    uint256 proverTip = 4 ether;
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(proverTip, 0x1);
    underlying.mint(address(portal), proverTip);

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
