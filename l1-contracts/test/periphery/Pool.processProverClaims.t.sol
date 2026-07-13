// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";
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

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";
import {Errors as PeripheryErrors} from "@periphery/Errors.sol";

/// @notice Coverage for `Pool.processProverClaims`. Each test seeds the mock outbox with a leaf
///         that hashes to the portal's expected L2->L1 message, wires the mock rollup to bind
///         the claimed `(epoch, checkpointNumber)` to the position the leaf index encodes, marks
///         the prover as having submitted a proof in the closed epoch, and submits the claim
///         through the Pool. Tests check that the right tip is released (or the right revert).
contract PoolProcessProverClaimsTest is OxidePortalBase {
  address internal constant PROVER = address(0xBEEF);
  address internal constant L1_RECIPIENT = address(0xA1);

  uint256 internal constant CLAIM_EPOCH = 9;

  /// @dev `PATH_LENGTH = 7` reserves the top `EPOCH_OUT_HASH_TREE_HEIGHT = 5` bits for the epoch
  ///      tree and leaves 2 for the per-checkpoint subtree. `LEAF_INDEX = 10` (= 0b0001010) puts
  ///      the checkpoint at index 2 within the epoch (1-indexed position 3).
  uint256 internal constant PATH_LENGTH = 7;
  uint256 internal constant LEAF_INDEX = 10;
  uint256 internal constant CHECKPOINT_INDEX_IN_EPOCH = 2;
  uint256 internal constant CHECKPOINT_NUMBER = 11;
  uint256 internal constant FIRST_CHECKPOINT_IN_EPOCH = CHECKPOINT_NUMBER - CHECKPOINT_INDEX_IN_EPOCH;
  /// @dev Smallest length that covers the message's checkpoint (1-indexed position 3).
  uint256 internal constant PROOF_LENGTH = CHECKPOINT_INDEX_IN_EPOCH + 1;

  /// @dev Reconstruct the same L2->L1 message the portal's `buildProverClaimContext` would
  ///      compute for the given content, so the outbox seeding lines up.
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

  function _wireRollupBoundary() internal {
    // `firstCheckpointInEpoch` in CLAIM_EPOCH; predecessor in an earlier epoch.
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH, bytes32(0));
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH - 1, bytes32(0));
    rollup.setCheckpoint(CHECKPOINT_NUMBER, DEFAULT_ARCHIVE_ROOT, CLAIM_EPOCH, bytes32(0));
  }

  function _buildClaim(IOxidePortal.WithdrawContent memory _content, bytes memory _teeSignature)
    internal
    returns (ProverClaimLib.ProverClaim memory claim, bytes32 messageHash)
  {
    messageHash = _expectedMessageHash(_content);
    (bytes32 root, bytes32[] memory path) = _buildPath(messageHash, LEAF_INDEX, PATH_LENGTH);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, root);

    bytes memory claimData = abi.encodePacked(
      IOxidePortal.withdraw.selector,
      abi.encode(
        IOxidePortal.ProverClaimArgs({
          content: _content,
          epochNumber: CLAIM_EPOCH,
          leafIndex: LEAF_INDEX,
          checkpointNumber: CHECKPOINT_NUMBER,
          withdrawalId: WITHDRAWAL_ID,
          teeSignature: _teeSignature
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
        tip: _content.proverTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalProverClaimPolicyData({
            recipient: _content.recipient, recipientAmount: _content.amount - _content.processorTip - _content.proverTip
          })
        )
      })
    });
  }

  function _seedClaim(uint256 _proverTip, uint256 _randomness)
    internal
    returns (ProverClaimLib.ProverClaim memory claim, IOxidePortal.WithdrawContent memory content)
  {
    _wireRollupBoundary();
    rollup.setHasSubmitted(CLAIM_EPOCH, PROOF_LENGTH, PROVER, true);

    content = IOxidePortal.WithdrawContent({
      recipient: L1_RECIPIENT, amount: 100 ether, processorTip: 0, proverTip: _proverTip, randomness: _randomness
    });
    bytes memory sig = _signTee(teePk, _teeDigest(content));
    (claim,) = _buildClaim(content, sig);
  }

  function _teeDigest(IOxidePortal.WithdrawContent memory _content) internal view returns (bytes32) {
    bytes32 messageHash = _expectedMessageHash(_content);
    return _teeWithdrawalFinalDigest(DEFAULT_ARCHIVE_ROOT, WITHDRAWAL_ID, messageHash);
  }

  bytes32 internal constant WITHDRAWAL_ID = bytes32(uint256(0xC1A1));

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
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));

    assertEq(underlying.balanceOf(PROVER), proverTip);
    assertEq(underlying.balanceOf(address(portal)), 0);

    // Claim slot is now marked; any further claim on the same leaf is locked out.
    uint256 leafId = (1 << claim.path.length) + claim.subsidyContext.messageLeafIndex;
    assertTrue(pool.$claimed(address(portal), CLAIM_EPOCH, leafId));
  }

  function test_GivenRelayedSubmission_WhenProcessProverClaims_ThenProverCollects()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-relay")
  {
    // Anyone may submit on the prover's behalf; rewards still ship to the prover, and the
    // per-leaf dedup locks out any later claim against the same leaf — including one nominally
    // on the relayer's behalf.
    uint256 proverTip = 3 ether;
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(proverTip, 0x100);
    underlying.mint(address(portal), proverTip);

    address relayer = address(0xC0DE);
    uint256 relayerBefore = underlying.balanceOf(relayer);
    uint256 proverBefore = underlying.balanceOf(PROVER);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(relayer);
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));

    assertEq(underlying.balanceOf(PROVER) - proverBefore, proverTip);
    assertEq(underlying.balanceOf(relayer), relayerBefore);

    uint256 leafId = (1 << claim.path.length) + claim.subsidyContext.messageLeafIndex;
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
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));

    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.OxidePortal__WithdrawalProverClaimAlreadyMade.selector, WITHDRAWAL_ID)
    );
    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenProverDidNotSubmit_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-no-submit")
  {
    // Pass a prover address the rollup never recorded a submission for. Any caller may submit.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x4);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    address rando = address(0xDEAD);
    vm.expectRevert(
      abi.encodeWithSelector(PeripheryErrors.ProverClaim__ProverDidNotSubmit.selector, rando, CLAIM_EPOCH, PROOF_LENGTH)
    );
    pool.processProverClaims(portal, subsidyManager, rando, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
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

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        PeripheryErrors.ProverClaim__ProofCheckpointNotInEpoch.selector, proofCheckpointNumber, CLAIM_EPOCH
      )
    );
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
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
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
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
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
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
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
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
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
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
    rollup.setCheckpoint(CHECKPOINT_NUMBER + 2, bytes32(0), CLAIM_EPOCH, bytes32(0));
    claim.proofLength = longerLength;
    underlying.mint(address(portal), proverTip);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));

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
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenCheckpointEpochMismatch_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-ckpt-mismatch")
  {
    // Remap the first checkpoint of the claim's epoch to a different epoch — the binding check
    // catches the prover-supplied `checkpointNumber` being inconsistent with `epochNumber`.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x7);
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH + 5, bytes32(0));

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        PeripheryErrors.ProverClaim__CheckpointEpochMismatch.selector, CHECKPOINT_NUMBER, CLAIM_EPOCH
      )
    );
    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenCheckpointNotAtBoundary_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-ckpt-boundary")
  {
    // Push the predecessor of `firstCheckpointInEpoch` into the same epoch → the candidate isn't
    // actually the first checkpoint of `CLAIM_EPOCH`, so the binding fails.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x8);
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH, bytes32(0));

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(
      abi.encodeWithSelector(
        PeripheryErrors.ProverClaim__CheckpointNotEpochBoundary.selector, CHECKPOINT_NUMBER, CLAIM_EPOCH
      )
    );
    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenWrongRecipient_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-wrong-recipient")
  {
    // Build a sibling Pool with this portal *unregistered* → the registration gate fires first.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0x9);
    Pool fresh = new Pool(IRollup(address(rollup)), OWNER);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(PeripheryErrors.Pool__PortalNotRegistered.selector);
    vm.prank(PROVER);
    fresh.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenRewardBelowMin_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-min-reward")
  {
    // The prover demands a higher floor than the tip + subsidy stub-zero can satisfy. This fires
    // before the Portal call, so the rest of the eligibility plumbing isn't exercised.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xA);
    underlying.mint(address(portal), 1 ether);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(PeripheryErrors.Pool__ProverRewardBelowFloor.selector);
    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 5 ether, batch: 0}));
  }

  function test_GivenSubsidyContextTipMismatch_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-context-mismatch-tip")
  {
    // The prover claims a higher prover tip than the message content actually commits to. The
    // SubsidyManager precheck passes (it trusts the subsidyContext blindly), but once the Portal
    // returns the real `proverTip` the Pool's context-match check fires.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xB);
    claim.subsidyContext.tip = 2 ether;
    underlying.mint(address(portal), 1 ether);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(PeripheryErrors.Pool__ContextMismatch.selector);
    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenSubsidyContextSelectorMismatch_WhenProcessProverClaims_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-context-mismatch-selector")
  {
    // The prover passes a non-canonical selector. The Portal only ever reports
    // `withdraw.selector` for prover claims, so the context-match check rejects.
    (ProverClaimLib.ProverClaim memory claim,) = _seedClaim(1 ether, 0xC);
    claim.subsidyContext.operationSelector = IOxidePortal.refundWithdrawal.selector;
    underlying.mint(address(portal), 1 ether);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](1);
    batch[0] = claim;

    vm.expectRevert(PeripheryErrors.Pool__ContextMismatch.selector);
    vm.prank(PROVER);
    pool.processProverClaims(portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenMixedOutcomes_WhenAllowSkipProcess_ThenOnlySuccessfulSettled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-prover-skip")
  {
    // A passes and collects. B is a same-leaf copy with its subsidyContext.tip lowered below the
    // min-reward floor, so it's skipped before the Portal call (and never reaches the dedup
    // check). C is another same-leaf copy at the right tip; once A's claim is recorded the dedup
    // check trips inside the try/catch.
    uint256 tipA = 5 ether;
    (ProverClaimLib.ProverClaim memory cA,) = _seedClaim(tipA, 0xA1);
    ProverClaimLib.ProverClaim memory cB = _replicateClaim(cA);
    cB.subsidyContext.tip = 1 ether;
    ProverClaimLib.ProverClaim memory cC = _replicateClaim(cA);
    underlying.mint(address(portal), tipA);

    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](3);
    batch[0] = cA;
    batch[1] = cB;
    batch[2] = cC;

    Pool.ProcessResult[] memory results = pool.processProverClaimsAllowingSkip(
      portal, subsidyManager, PROVER, batch, Pool.RewardFloors({perOp: 3 ether, batch: 0})
    );

    assertEq(results.length, 3);
    assertTrue(results[0].success);
    assertFalse(results[1].success);
    assertFalse(results[2].success);

    assertEq(underlying.balanceOf(PROVER), tipA);
    assertEq(underlying.balanceOf(address(portal)), 0);
  }

  function _replicateClaim(ProverClaimLib.ProverClaim memory _src)
    internal
    pure
    returns (ProverClaimLib.ProverClaim memory copy)
  {
    copy.claimData = _src.claimData;
    copy.path = _src.path;
    copy.proofLength = _src.proofLength;
    copy.subsidyContext = ITippedPortal.RewardContext({
      operationSelector: _src.subsidyContext.operationSelector,
      epochNumber: _src.subsidyContext.epochNumber,
      checkpointNumber: _src.subsidyContext.checkpointNumber,
      messageLeafIndex: _src.subsidyContext.messageLeafIndex,
      pathLength: _src.subsidyContext.pathLength,
      tip: _src.subsidyContext.tip,
      policyData: _src.subsidyContext.policyData
    });
  }

  function test_GivenTryProcessProverClaim_WhenCalledExternally_ThenReverts() external givenPortalIsInitialized {
    // `tryProcessProverClaim` is only reachable via the skip path's self-call; a direct external
    // caller would otherwise be able to mark a claim as recorded without paying out the prover.
    ProverClaimLib.ProverClaim memory empty;
    vm.expectRevert(PeripheryErrors.Pool__NotSelf.selector);
    pool.tryProcessProverClaim(portal, PROVER, empty);
  }

  function test_GivenZeroProver_WhenProcessProverClaims_ThenReverts() external givenPortalIsInitialized {
    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](0);
    vm.expectRevert(PeripheryErrors.Pool__InvalidProver.selector);
    pool.processProverClaims(portal, subsidyManager, address(0), batch, Pool.RewardFloors({perOp: 0, batch: 0}));
  }

  function test_GivenZeroProver_WhenProcessProverClaimsAllowingSkip_ThenReverts() external givenPortalIsInitialized {
    ProverClaimLib.ProverClaim[] memory batch = new ProverClaimLib.ProverClaim[](0);
    vm.expectRevert(PeripheryErrors.Pool__InvalidProver.selector);
    pool.processProverClaimsAllowingSkip(
      portal, subsidyManager, address(0), batch, Pool.RewardFloors({perOp: 0, batch: 0})
    );
  }
}

