// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Coverage for the optional first-prover capture pathway: the `prepareFirstProver`
///         / `recordFirstProver` pair that lets a prover claim sole entitlement to the prover
///         rewards for messages made consumable by a specific checkpoint, plus the gating it
///         introduces on subsequent prover-claim batches.
contract PoolFirstProverTest is OxidePortalBase {
  address internal constant PROVER = address(0xBEEF);
  address internal constant OTHER_PROVER = address(0xC0DE);
  address internal constant L1_RECIPIENT = address(0xA1);

  uint256 internal constant CLAIM_EPOCH = 9;
  uint256 internal constant PATH_LENGTH = 7;
  uint256 internal constant LEAF_INDEX = 10;
  uint256 internal constant CHECKPOINT_INDEX_IN_EPOCH = 2;
  uint256 internal constant CHECKPOINT_NUMBER = 11;
  uint256 internal constant FIRST_CHECKPOINT_IN_EPOCH = CHECKPOINT_NUMBER - CHECKPOINT_INDEX_IN_EPOCH;
  uint256 internal constant PROOF_LENGTH = CHECKPOINT_INDEX_IN_EPOCH + 1;
  bytes32 internal constant WITHDRAWAL_ID = bytes32(uint256(0xC1A1));

  event FirstProverRecorded(uint256 indexed checkpointNumber, address indexed prover);

  // ─── helpers reused / adapted from Pool.processProverClaims.t.sol ───

  function _expectedMessageHash(IOxidePortal.WithdrawContent memory _content) internal view returns (bytes32) {
    bytes32 contentHash = Hash.sha256ToField(
      abi.encodeWithSignature(
        "tippedWithdraw(address,uint256,uint256,uint256,uint256)",
        _content.recipient,
        _content.amount,
        _content.processorTip,
        _content.proverTip,
        _content.randomness
      )
    );
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: L2_PORTAL, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(portal), chainId: block.chainid}),
      content: contentHash
    });
    return Hash.sha256ToField(message);
  }

  function _buildPath(bytes32 _leaf, uint256 _leafIndex, uint256 _depth)
    internal
    pure
    returns (bytes32 root, bytes32[] memory path)
  {
    path = new bytes32[](_depth);
    bytes32 acc = _leaf;
    for (uint256 h = 0; h < _depth; h++) {
      path[h] = bytes32(uint256(0xA0) + h);
      bool isRight = ((_leafIndex >> h) & 1) == 1;
      acc = isRight ? Hash.sha256ToField(bytes.concat(path[h], acc)) : Hash.sha256ToField(bytes.concat(acc, path[h]));
    }
    root = acc;
  }

  function _seedClaim(uint256 _proverTip, uint256 _randomness, address _prover)
    internal
    returns (ProverClaimLib.ProverClaim memory claim)
  {
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH - 1, bytes32(0));
    rollup.setCheckpoint(CHECKPOINT_NUMBER, DEFAULT_ARCHIVE_ROOT, CLAIM_EPOCH, bytes32(0));
    rollup.setHasSubmitted(CLAIM_EPOCH, PROOF_LENGTH, _prover, true);

    IOxidePortal.WithdrawContent memory content = IOxidePortal.WithdrawContent({
      recipient: L1_RECIPIENT, amount: 100 ether, processorTip: 0, proverTip: _proverTip, randomness: _randomness
    });
    bytes32 messageHash = _expectedMessageHash(content);
    (bytes32 root, bytes32[] memory path) = _buildPath(messageHash, LEAF_INDEX, PATH_LENGTH);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, root);
    bytes memory sig = _signTee(teePk, _teeWithdrawalFinalDigest(DEFAULT_ARCHIVE_ROOT, WITHDRAWAL_ID, messageHash));

    bytes memory claimData = abi.encodePacked(
      IOxidePortal.withdraw.selector,
      abi.encode(
        IOxidePortal.ProverClaimArgs({
          content: content,
          epochNumber: CLAIM_EPOCH,
          leafIndex: LEAF_INDEX,
          checkpointNumber: CHECKPOINT_NUMBER,
          withdrawalId: WITHDRAWAL_ID,
          teeSignature: sig
        })
      )
    );

    claim = ProverClaimLib.ProverClaim({
      claimData: claimData,
      path: path,
      proofLength: PROOF_LENGTH,
      subsidyContext: ITippedPortal.RewardContext({
        operationSelector: IOxidePortal.withdraw.selector,
        epochNumber: CLAIM_EPOCH,
        checkpointNumber: CHECKPOINT_NUMBER,
        messageLeafIndex: LEAF_INDEX,
        pathLength: path.length,
        tip: _proverTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalProverClaimPolicyData({
            recipient: L1_RECIPIENT, recipientAmount: 100 ether - _proverTip
          })
        )
      })
    });
  }

  /// @dev Wire the rollup so `recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, _prover)` passes
  ///      its post-proof checks: epoch boundary lookup for the captured checkpoint resolves to
  ///      CLAIM_EPOCH, the boundary check sees the predecessor in an earlier epoch, and
  ///      `getHasSubmitted` recognises `_prover` as a submitter at the right `(epoch, length)`.
  ///      Preserves the `DEFAULT_ARCHIVE_ROOT` at `CHECKPOINT_NUMBER` set by `OxidePortalBase.setUp`
  ///      so downstream prover-claim verification through the portal still resolves the archive.
  function _wireRollupForRecord(address _prover) internal {
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH - 1, bytes32(0));
    rollup.setCheckpoint(CHECKPOINT_NUMBER, DEFAULT_ARCHIVE_ROOT, CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(CHECKPOINT_NUMBER, DEFAULT_ARCHIVE_ROOT, CLAIM_EPOCH, bytes32(0));
    rollup.setHasSubmitted(CLAIM_EPOCH, PROOF_LENGTH, _prover, true);
  }

  // ─── prepareFirstProver ───

  function test_GivenCheckpointAlreadyProven_WhenPrepareFirstProver_ThenReverts() external {
    // The proof window for first-prover capture has passed: the checkpoint we're trying to claim
    // is already proven, so no proof we could submit in this tx would advance the rollup tip to
    // exactly that checkpoint. Fail closed at prepare time rather than wasting gas later.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.Pool__CheckpointAlreadyProven.selector, CHECKPOINT_NUMBER, CHECKPOINT_NUMBER)
    );
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
  }

  function test_GivenZeroProver_WhenPrepareFirstProver_ThenReverts() external {
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    vm.expectRevert(Errors.Pool__InvalidProver.selector);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, address(0));
  }

  function test_GivenCheckpointStillPending_WhenPrepareFirstProver_ThenStagesFlag() external {
    // Proven tip is behind the target checkpoint → prepare must succeed. The flag itself is
    // transient; we verify it indirectly by running the full prepare → advance proven → record
    // sequence below.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    // Permanent state untouched by prepare alone.
    assertEq(pool.$firstProver(CHECKPOINT_NUMBER), address(0));
  }

  // ─── recordFirstProver ───

  function test_GivenNoPrepare_WhenRecordFirstProver_ThenReverts() external {
    // Without the transient flag, anyone could otherwise call `recordFirstProver(checkpoint,
    // self)` right after a proof submitted by someone else and steal the captured spot. The
    // prepare-flag gate is what makes capture safe across uncoordinated callers.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);
    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__FirstProverNotPrepared.selector, CHECKPOINT_NUMBER, PROVER));
    pool.recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, PROVER);
  }

  function test_GivenCheckpointNotJustProven_WhenRecordFirstProver_ThenReverts() external {
    // Proven tip didn't advance to exactly the target — either the proof never landed in this tx,
    // or it landed but stretched past the captured checkpoint (empty epochs can absorb several
    // checkpoints in one go). Either way the prover hasn't proven they made *this* checkpoint
    // consumable.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    // Proof never lands — proven tip stays behind.
    vm.expectRevert(
      abi.encodeWithSelector(Errors.Pool__CheckpointNotJustProven.selector, CHECKPOINT_NUMBER, CHECKPOINT_NUMBER - 1)
    );
    pool.recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, PROVER);
  }

  function test_GivenAlreadyRecorded_WhenRecordFirstProver_ThenReverts() external {
    // Two competing provers, both prepared in this tx, both call record. The first one wins and
    // writes permanent state; the second hits `FirstProverAlreadyRecorded` and the slot stays
    // bound to the original prover.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, OTHER_PROVER);
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);
    _wireRollupForRecord(PROVER);
    pool.recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, PROVER);
    assertEq(pool.$firstProver(CHECKPOINT_NUMBER), PROVER);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__FirstProverAlreadyRecorded.selector, CHECKPOINT_NUMBER, PROVER));
    pool.recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, OTHER_PROVER);
  }

  function test_GivenProverDidNotSubmit_WhenRecordFirstProver_ThenReverts() external {
    // Transient flag set and proven tip just advanced to the captured checkpoint, but the rollup
    // doesn't list the candidate prover among the submitters for `(epoch, proofLength)`. The
    // candidate cannot have been the one whose proof made this checkpoint consumable, so capture
    // is rejected — closes the door on someone preparing a flag for a prover they don't control.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);
    // Wire boundaries but leave `hasSubmitted` unset for PROVER.
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH - 1, bytes32(0));
    rollup.setCheckpoint(CHECKPOINT_NUMBER, DEFAULT_ARCHIVE_ROOT, CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(CHECKPOINT_NUMBER, bytes32(0), CLAIM_EPOCH, bytes32(0));

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__ProverDidNotSubmit.selector, PROVER, CLAIM_EPOCH, PROOF_LENGTH));
    pool.recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, PROVER);
  }

  function test_GivenZeroProofLength_WhenRecordFirstProver_ThenReverts() external {
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__InvalidProofLengthForCheckpoint.selector, CHECKPOINT_NUMBER, 0));
    pool.recordFirstProver(CHECKPOINT_NUMBER, 0, PROVER);
  }

  function test_GivenInvalidProofLength_WhenRecordFirstProver_ThenReverts() external {
    // The caller passes a `proofLength` that doesn't put the captured checkpoint at exactly that
    // position within its epoch. Even if the prover has submitted that length, the proof of that
    // length couldn't have advanced the tip onto the captured checkpoint — the length is rejected
    // before `getHasSubmitted` runs.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);
    // Boundary wiring as in the happy path.
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH - 1, bytes32(0));
    rollup.setCheckpoint(CHECKPOINT_NUMBER, DEFAULT_ARCHIVE_ROOT, CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(CHECKPOINT_NUMBER, bytes32(0), CLAIM_EPOCH, bytes32(0));
    // Pretend PROVER submitted at the wrong length too — the consistency check still fails first.
    uint256 wrongLength = PROOF_LENGTH + 1;
    rollup.setHasSubmitted(CLAIM_EPOCH, wrongLength, PROVER, true);
    // `wrongLength = PROOF_LENGTH + 1 = 4` implies `firstCheckpointInEpoch = CHECKPOINT_NUMBER - 3 = 8`,
    // which is in CLAIM_EPOCH - 1 (the predecessor). The shared boundary helper sees the
    // candidate first-checkpoint sitting in a different epoch and reverts with
    // `CheckpointEpochMismatch`, carrying the captured checkpoint into the revert reason.

    vm.expectRevert(
      abi.encodeWithSelector(Errors.ProverClaim__CheckpointEpochMismatch.selector, CHECKPOINT_NUMBER, CLAIM_EPOCH)
    );
    pool.recordFirstProver(CHECKPOINT_NUMBER, wrongLength, PROVER);
  }

  function test_GivenPreparedAndProven_WhenRecordFirstProver_ThenWritesAndEmits() external {
    // Happy path: prepare before the proof, the proof lands and advances the proven tip to
    // exactly the target, the rollup lists the prover among the submitters at the right length,
    // record locks the prover in for the checkpoint.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);
    _wireRollupForRecord(PROVER);

    vm.expectEmit(true, true, false, false, address(pool));
    emit FirstProverRecorded(CHECKPOINT_NUMBER, PROVER);
    pool.recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, PROVER);

    assertEq(pool.$firstProver(CHECKPOINT_NUMBER), PROVER);
  }

  // ─── eligibility gate on processProverClaims ───

  function test_GivenNoFirstProver_WhenProcessProverClaims_ThenAnyProverCanClaim()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-first-prover-unset")
  {
    // No first prover recorded for the message's checkpoint → the existing first-come-first-
    // served behaviour through `$claimed` still applies. The claim succeeds.
    uint256 proverTip = 2 ether;
    ProverClaimLib.ProverClaim memory claim = _seedClaim(proverTip, 0x1, PROVER);
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
    assertEq(underlying.balanceOf(PROVER), proverTip);
  }

  function test_GivenFirstProverSet_WhenSameProverClaims_ThenSucceeds()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-first-prover-match")
  {
    // Record the captured prover for the message's checkpoint, then submit the matching claim.
    // The eligibility gate passes (claimant == recorded first prover) and the tip releases.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);
    _wireRollupForRecord(PROVER);
    pool.recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, PROVER);

    uint256 proverTip = 3 ether;
    ProverClaimLib.ProverClaim memory claim = _seedClaim(proverTip, 0x2, PROVER);
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
    assertEq(underlying.balanceOf(PROVER), proverTip);
  }

  function test_GivenFirstProverSet_WhenDifferentProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-first-prover-locked-out")
  {
    // PROVER captured the checkpoint; OTHER_PROVER also submitted a proof of the same length and
    // would otherwise win the race for the prover tip on a first-claim-wins basis, but the
    // captured slot locks them out.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);
    _wireRollupForRecord(PROVER);
    pool.recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, PROVER);

    uint256 proverTip = 4 ether;
    ProverClaimLib.ProverClaim memory claim = _seedClaim(proverTip, 0x3, OTHER_PROVER);
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(abi.encodeWithSelector(Errors.ProverClaim__NotFirstProver.selector, CHECKPOINT_NUMBER, PROVER));
    vm.prank(OTHER_PROVER);
    pool.processProverClaims(portal, subsidyManager, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenFirstProverSet_BeyondClaimantProofLength_ThenShortClaimReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-first-prover-beyond-claimant-length")
  {
    // The message lives at `CHECKPOINT_NUMBER` (position 3 in the epoch). PROVER captures at a
    // *later* in-epoch checkpoint than the message — checkpoint `CHECKPOINT_NUMBER + 2`,
    // i.e. position 5, captured with proofLength 5. OTHER_PROVER, who submitted at the message's
    // own position 3, tries to claim with `proofLength = PROOF_LENGTH = 3`. The first-loop scan
    // [messageCheckpoint, proofCheckpoint] sees no captures, but the rest-of-epoch scan finds
    // PROVER's capture in the same epoch and rejects the short claim — non-capturers cannot
    // bypass a longer capture by submitting at a shorter `proofLength`.
    uint256 captureCheckpoint = CHECKPOINT_NUMBER + 2;
    uint256 capturedProofLength = PROOF_LENGTH + 2; // = position of captureCheckpoint in epoch

    // Wire the rollup so the capture's checkpoint resolves to CLAIM_EPOCH, the boundary derivation
    // points at FIRST_CHECKPOINT_IN_EPOCH, and PROVER appears in the submitter set at length 5.
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH - 1, bytes32(0));
    rollup.setCheckpoint(CHECKPOINT_NUMBER, DEFAULT_ARCHIVE_ROOT, CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(captureCheckpoint, bytes32(0), CLAIM_EPOCH, bytes32(0));
    rollup.setHasSubmitted(CLAIM_EPOCH, capturedProofLength, PROVER, true);

    // Capture PROVER at the later checkpoint.
    rollup.setProvenCheckpointNumber(captureCheckpoint - 1);
    pool.prepareFirstProver(captureCheckpoint, PROVER);
    rollup.setProvenCheckpointNumber(captureCheckpoint);
    pool.recordFirstProver(captureCheckpoint, capturedProofLength, PROVER);
    assertEq(pool.$firstProver(captureCheckpoint), PROVER);

    // OTHER_PROVER claims for the message at the earlier checkpoint with the shorter proofLength.
    uint256 proverTip = 4 ether;
    ProverClaimLib.ProverClaim memory claim = _seedClaim(proverTip, 0x42, OTHER_PROVER);
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(abi.encodeWithSelector(Errors.ProverClaim__LongerCaptureExists.selector, captureCheckpoint, PROVER));
    vm.prank(OTHER_PROVER);
    pool.processProverClaims(portal, subsidyManager, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenCapturedProverClaimsWithShorterProofLength_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-first-prover-self-blocked")
  {
    // PROVER captures at `CHECKPOINT_NUMBER + 2` (position 5) but tries to claim the message at
    // `CHECKPOINT_NUMBER` (position 3) with `proofLength = PROOF_LENGTH = 3`. The first-loop scan
    // sees no captures in [position 3, position 3] — PROVER's capture is at position 5, beyond
    // it. The rest-loop scan finds PROVER's own capture in the same epoch and reverts, even
    // though the claimant matches the registered prover: the rest-loop intentionally treats any
    // longer same-epoch capture as a block on the shorter-`proofLength` claim. PROVER would have
    // to claim with `proofLength = 5` to anchor the claim against their captured proof.
    uint256 captureCheckpoint = CHECKPOINT_NUMBER + 2;
    uint256 capturedProofLength = PROOF_LENGTH + 2;

    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH - 1, bytes32(0));
    rollup.setCheckpoint(CHECKPOINT_NUMBER, DEFAULT_ARCHIVE_ROOT, CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(captureCheckpoint, bytes32(0), CLAIM_EPOCH, bytes32(0));
    rollup.setHasSubmitted(CLAIM_EPOCH, capturedProofLength, PROVER, true);

    rollup.setProvenCheckpointNumber(captureCheckpoint - 1);
    pool.prepareFirstProver(captureCheckpoint, PROVER);
    rollup.setProvenCheckpointNumber(captureCheckpoint);
    pool.recordFirstProver(captureCheckpoint, capturedProofLength, PROVER);

    uint256 proverTip = 2 ether;
    ProverClaimLib.ProverClaim memory claim = _seedClaim(proverTip, 0x43, PROVER);
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(abi.encodeWithSelector(Errors.ProverClaim__LongerCaptureExists.selector, captureCheckpoint, PROVER));
    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenFirstProverInNextEpoch_ThenClaimNotBlocked()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-first-prover-cross-epoch")
  {
    // A capture exists at a checkpoint number the scan would numerically reach, but the
    // captured checkpoint sits in a *different* epoch (CLAIM_EPOCH + 1). The lazy epoch check
    // inside the scan refuses to honour cross-epoch captures and breaks, falling through to
    // the per-leaf first-claim-wins path. PROVER (the message's epoch submitter) claims
    // successfully.
    uint256 nextEpochCheckpoint = CHECKPOINT_NUMBER + 1;

    // Wire only what the capture needs: nextEpochCheckpoint maps to CLAIM_EPOCH + 1; its
    // predecessor (DEFAULT_CHECKPOINT_NUMBER = 11) was wired by OxidePortalBase.setUp into epoch 2,
    // which satisfies `getEpochForCheckpoint(predecessor) < CLAIM_EPOCH + 1`; OTHER_PROVER has a
    // submission of length 1 in CLAIM_EPOCH + 1.
    rollup.setCheckpoint(nextEpochCheckpoint, bytes32(0), CLAIM_EPOCH + 1, bytes32(0));
    rollup.setHasSubmitted(CLAIM_EPOCH + 1, 1, OTHER_PROVER, true);

    rollup.setProvenCheckpointNumber(nextEpochCheckpoint - 1);
    pool.prepareFirstProver(nextEpochCheckpoint, OTHER_PROVER);
    rollup.setProvenCheckpointNumber(nextEpochCheckpoint);
    pool.recordFirstProver(nextEpochCheckpoint, 1, OTHER_PROVER);
    assertEq(pool.$firstProver(nextEpochCheckpoint), OTHER_PROVER);

    // PROVER claims the message in CLAIM_EPOCH normally. The scan finds OTHER_PROVER's capture at
    // `nextEpochCheckpoint`, queries its epoch, sees CLAIM_EPOCH + 1, breaks, and falls through
    // to the standard `getHasSubmitted` check, which PROVER satisfies.
    uint256 proverTip = 2 ether;
    ProverClaimLib.ProverClaim memory claim = _seedClaim(proverTip, 0x77, PROVER);
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
    assertEq(underlying.balanceOf(PROVER), proverTip);
  }

  function test_GivenProofLengthReachesNextEpochCapture_ThenClaimRevertsBeforeHonouringCapture()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-first-prover-cross-epoch-covered")
  {
    uint256 nextEpochCheckpoint = CHECKPOINT_NUMBER + 1;
    uint256 crossingProofLength = PROOF_LENGTH + 1;

    rollup.setCheckpoint(nextEpochCheckpoint, bytes32(0), CLAIM_EPOCH + 1, bytes32(0));
    rollup.setHasSubmitted(CLAIM_EPOCH + 1, 1, OTHER_PROVER, true);

    rollup.setProvenCheckpointNumber(nextEpochCheckpoint - 1);
    pool.prepareFirstProver(nextEpochCheckpoint, OTHER_PROVER);
    rollup.setProvenCheckpointNumber(nextEpochCheckpoint);
    pool.recordFirstProver(nextEpochCheckpoint, 1, OTHER_PROVER);

    uint256 proverTip = 2 ether;
    ProverClaimLib.ProverClaim memory claim = _seedClaim(proverTip, 0x78, OTHER_PROVER);
    claim.proofLength = crossingProofLength;
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(Errors.ProverClaim__ProofCheckpointNotInEpoch.selector, nextEpochCheckpoint, CLAIM_EPOCH)
    );
    vm.prank(OTHER_PROVER);
    pool.processProverClaims(portal, subsidyManager, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenFirstProverSet_WhenAllowSkipBatch_ThenIneligibleEntriesAreSkipped()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-first-prover-skip")
  {
    // The range scan lives inside `ProverClaimLib.verify`, so the eligibility revert is one of
    // the per-claim verification failures the allow-skip path catches. The locked-out claim is
    // silently skipped; the batch settles whatever else succeeded.
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);
    _wireRollupForRecord(PROVER);
    pool.recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, PROVER);

    uint256 proverTip = 1 ether;
    ProverClaimLib.ProverClaim memory claim = _seedClaim(proverTip, 0x4, OTHER_PROVER);
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    uint256 before = underlying.balanceOf(OTHER_PROVER);
    vm.prank(OTHER_PROVER);
    Pool.ProcessResult[] memory results =
      pool.processProverClaimsAllowingSkip(portal, subsidyManager, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
    assertEq(results.length, 1);
    assertFalse(results[0].success);
    assertEq(underlying.balanceOf(OTHER_PROVER), before);
  }
}
