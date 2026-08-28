// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ProverClaimLib} from "@core/lib/ProverClaimLib.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IProverSubsidyManager} from "@core/interfaces/IProverSubsidyManager.sol";
import {ProverSubsidyManager} from "@periphery/ProverSubsidyManager.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";

import {ProverClaimBase} from "@test/core/ProverClaimBase.t.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";

contract ReentrantProverSubsidyManager is IProverSubsidyManager {
  IERC20 internal immutable UNDERLYING;
  address internal immutable PORTAL;
  bytes public reentryData;
  bytes4 public reentryError;

  constructor(IERC20 _underlying, address _portal) {
    UNDERLYING = _underlying;
    PORTAL = _portal;
  }

  function proverSubsidy(uint256) external pure returns (uint256) {
    return 1;
  }

  function setReentry(bytes calldata _reentryData) external {
    reentryData = _reentryData;
  }

  function release(uint256 _amount, address _recipient) external {
    require(msg.sender == PORTAL, "unauthorized portal");
    (bool success, bytes memory result) = PORTAL.call(reentryData);
    require(!success, "reentry succeeded");
    reentryError = bytes4(result);
    UNDERLYING.transfer(_recipient, _amount);
  }
}

/// @notice Coverage for `OxidePortal.claimProverTips` using claims staged by `ProverClaimBase`.
/// @dev Each test checks that the right tip is released or the right revert is raised.
contract OxidePortalClaimProverTipsTest is ProverClaimBase {
  function _freezeAtEpoch(uint256 _epochNumber, uint256 _checkpointCount) internal {
    _setCheckpoint(_epochNumber);
    outbox.setRoot(_epochNumber, _checkpointCount, bytes32(uint256(0xF11B)));
    vm.prank(OWNER);
    portal.freeze();
  }

  function test_GivenValidClaim_WhenClaimProverTips_ThenProverTipIsReleased()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-claim")
  {
    // Single prover, single message: full prover tip ships out of the Portal's escrow.
    uint256 proverTip = 4 ether;
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(proverTip, 0x1);
    underlying.mint(address(portal), proverTip);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));

    assertEq(underlying.balanceOf(PROVER), proverTip);
    assertEq(underlying.balanceOf(address(portal)), 0);

    // Claim slot is now marked; any further claim on the same leaf is locked out.
    uint256 leafId = (1 << claim.path.length) + claim.messageLeafIndex;
    assertTrue(portal.$claimed(CLAIM_EPOCH, leafId));
  }

  function test_GivenSubsidyManager_WhenClaimProverTips_ThenItPaysTheExactQuotedSubsidy()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-subsidy")
  {
    uint256 proverTip = 4 ether;
    uint256 subsidyPerClaim = 0.05 ether;
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(proverTip, 0x11);
    underlying.mint(address(portal), proverTip);

    ProverSubsidyManager manager = new ProverSubsidyManager(OWNER, address(portal));
    vm.prank(OWNER);
    manager.setSubsidyPerClaim(subsidyPerClaim);
    underlying.mint(address(manager), subsidyPerClaim);

    IOxidePortal.ProverClaim[] memory claims = new IOxidePortal.ProverClaim[](1);
    claims[0] = claim;

    vm.prank(PROVER);
    uint256 subsidy = portal.claimProverTips(claims, manager);

    assertEq(subsidy, subsidyPerClaim);
    assertEq(underlying.balanceOf(PROVER), proverTip + subsidyPerClaim);
    assertEq(underlying.balanceOf(address(manager)), 0);
  }

  function test_GivenReentrantSubsidyManager_WhenClaimProverTips_ThenPortalRejectsReentry()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-reentry")
  {
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0x12);
    underlying.mint(address(portal), 1 ether);

    ReentrantProverSubsidyManager manager =
      new ReentrantProverSubsidyManager(IERC20(address(underlying)), address(portal));
    underlying.mint(address(manager), 1);
    IOxidePortal.ProverClaim[] memory emptyClaims = new IOxidePortal.ProverClaim[](0);
    manager.setReentry(abi.encodeCall(IOxidePortal.claimProverTips, (emptyClaims, IProverSubsidyManager(address(0)))));

    IOxidePortal.ProverClaim[] memory claims = new IOxidePortal.ProverClaim[](1);
    claims[0] = claim;
    vm.prank(PROVER);
    portal.claimProverTips(claims, manager);

    assertEq(manager.reentryError(), bytes4(keccak256("ReentrancyGuardReentrantCall()")));
  }

  function test_GivenClaimBeforeFreezeEpoch_WhenClaimProverTips_ThenItPays()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-before-freeze")
  {
    _freezeAtEpoch(CLAIM_EPOCH + 1, PROOF_LENGTH);
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0x13);
    underlying.mint(address(portal), 1 ether);

    IOxidePortal.ProverClaim[] memory claims = new IOxidePortal.ProverClaim[](1);
    claims[0] = claim;
    vm.prank(PROVER);
    portal.claimProverTips(claims, IProverSubsidyManager(address(0)));

    assertEq(underlying.balanceOf(PROVER), 1 ether);
  }

  function test_GivenClaimInFreezeEpochWithinDepth_WhenClaimProverTips_ThenItPays()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-freeze-depth")
  {
    _freezeAtEpoch(CLAIM_EPOCH, PROOF_LENGTH);
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0x14);
    underlying.mint(address(portal), 1 ether);

    IOxidePortal.ProverClaim[] memory claims = new IOxidePortal.ProverClaim[](1);
    claims[0] = claim;
    vm.prank(PROVER);
    portal.claimProverTips(claims, IProverSubsidyManager(address(0)));

    assertEq(underlying.balanceOf(PROVER), 1 ether);
  }

  function test_GivenClaimInFreezeEpochPastDepth_WhenClaimProverTips_ThenItReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-freeze-past-depth")
  {
    _freezeAtEpoch(CLAIM_EPOCH, PROOF_LENGTH);
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0x15);
    claim.proofLength = PROOF_LENGTH + 1;

    IOxidePortal.ProverClaim[] memory claims = new IOxidePortal.ProverClaim[](1);
    claims[0] = claim;
    vm.expectRevert(CoreErrors.OxidePortal__ProofDepthPastFreeze.selector);
    vm.prank(PROVER);
    portal.claimProverTips(claims, IProverSubsidyManager(address(0)));
  }

  function test_GivenNonProverCaller_WhenClaimProverTips_ThenNothingConsumedAndProverStillCollects()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-relay")
  {
    // Rewards ship to `msg.sender`, so only the eligible prover can consume its claims.
    uint256 proverTip = 3 ether;
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(proverTip, 0x100);
    underlying.mint(address(portal), proverTip);

    address relayer = address(0xC0DE);
    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;
    uint256 leafId = (1 << claim.path.length) + claim.messageLeafIndex;

    vm.expectRevert(abi.encodeWithSelector(CoreErrors.ProverClaim__NotFirstProver.selector, CHECKPOINT_NUMBER, PROVER));
    vm.prank(relayer);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
    assertFalse(portal.$claimed(CLAIM_EPOCH, leafId));

    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));

    assertEq(underlying.balanceOf(PROVER), proverTip);
    assertEq(underlying.balanceOf(relayer), 0);
    assertTrue(portal.$claimed(CLAIM_EPOCH, leafId));
  }

  function test_GivenSameProverClaimsTwice_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-double-claim")
  {
    // Replaying the same claim hits the Portal's per-`withdrawalId` spent set before the
    // ProverClaimLib per-leaf `ClaimAlreadyTracked` check — the TEE signature commits to a
    // specific `withdrawalId`, so a second submission with the same args has the same id and is
    // rejected up front.
    uint256 proverTip = 2 ether;
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(proverTip, 0x2);
    underlying.mint(address(portal), proverTip);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));

    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.OxidePortal__WithdrawalProverClaimAlreadyMade.selector, WITHDRAWAL_ID)
    );
    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  function testFuzz_GivenClaimLeafIsAlreadyTracked_WhenClaimProverTips_ThenReplayReverts(uint256 _leafIndex)
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-leaf-replay-fuzz")
  {
    uint256 leavesPerCheckpoint = 1 << (PATH_LENGTH - 5);
    uint256 leafIndex = CHECKPOINT_INDEX_IN_EPOCH * leavesPerCheckpoint + bound(_leafIndex, 0, leavesPerCheckpoint - 1);
    uint256 proverTip = 2 ether;
    (IOxidePortal.ProverClaim memory claim, IOxidePortal.WithdrawContent memory content) = _seedClaim(proverTip, 0xF022);
    (bytes32 root, bytes32[] memory path) = _buildPath(_expectedMessageHash(content), leafIndex, PATH_LENGTH);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, root);
    claim.path = path;
    claim.messageLeafIndex = leafIndex;
    underlying.mint(address(portal), proverTip);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;
    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));

    uint256 leafId = (1 << PATH_LENGTH) + leafIndex;
    assertTrue(portal.$claimed(CLAIM_EPOCH, leafId));

    bytes32 replayWithdrawalId = bytes32(uint256(0xF023));
    claim.args.withdrawalId = replayWithdrawalId;
    claim.args.teeSignature = _signTee(
      teePk, _teeWithdrawalFinalDigest(DEFAULT_ARCHIVE_ROOT, replayWithdrawalId, _expectedMessageHash(content))
    );
    batch[0] = claim;
    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.ProverClaim__ClaimAlreadyTracked.selector, address(portal), CLAIM_EPOCH, leafId)
    );
    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  function test_GivenNonCapturedProver_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-no-submit")
  {
    // Call from an address that isn't the captured first prover for the message's checkpoint.
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0x4);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    address rando = address(0xDEAD);
    vm.expectRevert(abi.encodeWithSelector(CoreErrors.ProverClaim__NotFirstProver.selector, CHECKPOINT_NUMBER, PROVER));
    vm.prank(rando);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  function test_GivenProofCheckpointOutsideEpoch_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-length-too-big")
  {
    // A proof length that carries the claimed proof checkpoint outside the message epoch is
    // malformed. The verifier rejects it by checking the computed proof checkpoint's epoch.
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0xD1);
    uint256 badLength = Constants.MAX_CHECKPOINTS_PER_EPOCH + 1;
    claim.proofLength = badLength;
    uint256 proofCheckpointNumber = CHECKPOINT_NUMBER + badLength - PROOF_LENGTH;
    // The checkpoint exists and its log is readable; it just belongs to a later epoch than the claim.
    rollup.setCheckpoint(proofCheckpointNumber, bytes32(0), CLAIM_EPOCH + 1);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        CoreErrors.ProverClaim__ProofCheckpointNotInEpoch.selector, proofCheckpointNumber, CLAIM_EPOCH
      )
    );
    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  function test_GivenProofLengthBelowMessageCheckpoint_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-length-below")
  {
    // The message sits at 1-indexed position 3 within its epoch; a proof of length 2 covers only
    // checkpoints 1..2 and therefore can't include the message. The check rejects the claim.
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0xD2);
    uint256 shortLength = CHECKPOINT_INDEX_IN_EPOCH; // 1-indexed position is CHECKPOINT_INDEX_IN_EPOCH + 1
    claim.proofLength = shortLength;

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        CoreErrors.ProverClaim__ProofLengthBelowMessageCheckpoint.selector, shortLength, CHECKPOINT_INDEX_IN_EPOCH + 1
      )
    );
    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  function test_GivenOutboxPathTooShort_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-path-too-short")
  {
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0xD3);
    claim.path = new bytes32[](ProverClaimLib.EPOCH_OUT_HASH_TREE_HEIGHT - 1);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        CoreErrors.ProverClaim__PathTooShort.selector, claim.path.length, ProverClaimLib.EPOCH_OUT_HASH_TREE_HEIGHT
      )
    );
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  function test_GivenUnprovenEpoch_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-unproven")
  {
    // No outbox root inserted for the claim's epoch → nothing to anchor membership against.
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0x5);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, bytes32(0));

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(abi.encodeWithSelector(CoreErrors.ProverClaim__UnprovenEpoch.selector, CLAIM_EPOCH));
    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  function test_GivenRootOnlyAtOtherDepth_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-wrong-depth")
  {
    // The claim's membership root lives at the claimed proof's own slot (`proofLength`). Move it
    // to the neighbouring depth: the lookup targets the exact slot, so the claim finds no root.
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0x5);
    bytes32 root = outbox.getRootData(Epoch.wrap(CLAIM_EPOCH), PROOF_LENGTH);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, bytes32(0));
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH + 1, root);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(abi.encodeWithSelector(CoreErrors.ProverClaim__UnprovenEpoch.selector, CLAIM_EPOCH));
    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  function test_GivenProofLongerThanMessagePosition_WhenClaimProverTips_ThenProverCollects()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-longer-proof")
  {
    // The claimed proof extends two checkpoints past the message's own (covers positions 1..5,
    // message at 3) and no proof ever landed at the message's own prefix. The membership root
    // lives at the slot the claimed proof wrote, and the claim verifies against it.
    uint256 proverTip = 2 ether;
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(proverTip, 0xE1);
    uint256 longerLength = PROOF_LENGTH + 2;
    bytes32 root = outbox.getRootData(Epoch.wrap(CLAIM_EPOCH), PROOF_LENGTH);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, bytes32(0));
    outbox.setRoot(CLAIM_EPOCH, longerLength, root);
    rollup.setHasSubmitted(CLAIM_EPOCH, longerLength, PROVER, true);
    // The longer proof's end checkpoint must still sit inside the claim epoch.
    rollup.setCheckpoint(CHECKPOINT_NUMBER + 2, bytes32(0), CLAIM_EPOCH);
    claim.proofLength = longerLength;
    underlying.mint(address(portal), proverTip);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));

    assertEq(underlying.balanceOf(PROVER), proverTip);
  }

  function test_GivenMembershipFails_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-bad-path")
  {
    // Corrupt the prover-supplied sibling path: the Portal's TEE-signature check still passes
    // (content is untouched), but the Portal's outbox membership reconstruction lands at a
    // different root.
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0x6);
    claim.path[0] = bytes32(uint256(0xDEADBEEF));

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.expectPartialRevert(Errors.MerkleLib__InvalidRoot.selector);
    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  function test_GivenCheckpointEpochMismatch_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-ckpt-mismatch")
  {
    // Remap the first checkpoint of the claim's epoch to a different epoch — the binding check
    // catches the prover-supplied `checkpointNumber` being inconsistent with `epochNumber`.
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0x7);
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH + 5);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.ProverClaim__CheckpointEpochMismatch.selector, CHECKPOINT_NUMBER, CLAIM_EPOCH)
    );
    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  function test_GivenCheckpointNotAtBoundary_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-ckpt-boundary")
  {
    // Push the predecessor of `firstCheckpointInEpoch` into the same epoch → the candidate isn't
    // actually the first checkpoint of `CLAIM_EPOCH`, so the binding fails.
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(1 ether, 0x8);
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        CoreErrors.ProverClaim__CheckpointNotEpochBoundary.selector, CHECKPOINT_NUMBER, CLAIM_EPOCH
      )
    );
    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }

  /// @dev The rollup keeps a checkpoint's log in a circular buffer. `assertFirstCheckpointInEpoch` reads the
  ///      checkpoint before the epoch's first, so that predecessor decides how long a claim stays submittable:
  ///      it works while `pending < (firstCheckpointInEpoch - 1) + ROUNDABOUT_SIZE`.
  uint256 internal constant OLDEST_READ_CHECKPOINT = FIRST_CHECKPOINT_IN_EPOCH - 1;

  function test_GivenPendingAtTheEdgeOfTheWindow_WhenClaimProverTips_ThenStillClaims()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-claim-edge")
  {
    uint256 proverTip = 4 ether;
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(proverTip, 0x1);
    underlying.mint(address(portal), proverTip);

    // The last pending tip that still keeps the epoch-boundary checkpoint's log readable.
    rollup.setPendingCheckpointNumber(OLDEST_READ_CHECKPOINT + rollup.ROUNDABOUT_SIZE() - 1);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));

    assertEq(underlying.balanceOf(PROVER), proverTip, "the last claimable checkpoint still pays");
  }

  function test_GivenPendingPastTheWindow_WhenClaimProverTips_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-claim-expired")
  {
    (IOxidePortal.ProverClaim memory claim,) = _seedClaim(4 ether, 0x1);
    underlying.mint(address(portal), 4 ether);

    // One past the edge: the epoch-boundary checkpoint has been overwritten, so the claim can never land again.
    uint256 upperLimit = OLDEST_READ_CHECKPOINT + rollup.ROUNDABOUT_SIZE();
    rollup.setPendingCheckpointNumber(upperLimit);

    IOxidePortal.ProverClaim[] memory batch = new IOxidePortal.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.Rollup__UnavailableTempCheckpointLog.selector, OLDEST_READ_CHECKPOINT, upperLimit, upperLimit
      )
    );
    portal.claimProverTips(batch, IProverSubsidyManager(address(0)));
  }
}
