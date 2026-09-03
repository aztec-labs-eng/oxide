// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox, MAX_CHECKPOINTS_PER_EPOCH} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {MerkleLib} from "@aztec/core/libraries/crypto/MerkleLib.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {IHaveVersion, IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";
import {Caps} from "./Caps.sol";
import {IOxidePortal} from "./interfaces/IOxidePortal.sol";
import {ITeeRegistry} from "@core/interfaces/ITeeRegistry.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {ProverClaimLib} from "./lib/ProverClaimLib.sol";
import {IProverSubsidyManager} from "@core/interfaces/IProverSubsidyManager.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@core/lib/Errors.sol";

/**
 * @notice Portal that escrows the token and handles deposits and withdrawals to and from L2. On top of standard Noir
 * proofs requires also TEE signatures. See engineering-design-docs/oxide.md for more details.
 */
contract OxidePortal is Caps, ReentrancyGuardTransient, IOxidePortal {
  using SafeERC20 for IERC20;

  /// @notice The single token this portal escrows.
  IERC20 public immutable UNDERLYING;

  IInbox public immutable INBOX;
  IOutbox public immutable OUTBOX;
  IRollup public immutable ROLLUP;
  IRegistry public immutable REGISTRY;

  IVerifier public immutable FROZEN_NOTES_REFUND_VERIFIER;
  IVerifier public immutable FROZEN_DEPOSIT_REFUND_VERIFIER;
  IVerifier public immutable UNPROCESSED_DEPOSIT_REFUND_VERIFIER;

  uint256 public immutable ROLLUP_VERSION;

  /// @notice The registry the portal asks whether a withdrawal signer is a registered TEE.
  ITeeRegistry public immutable TEE_REGISTRY;

  /// @notice The L2 token this portal is bound to, fixed at construction.
  bytes32 public immutable L2_TOKEN;

  /// @notice Receives the FPC funding cut skimmed from deposits and non-frozen withdrawals.
  address public immutable FPC_FUNDER;

  /// @notice Flat cut in underlying units taken from each deposit and non-frozen withdrawal.
  uint256 public immutable FPC_FUNDING_CUT;

  /// @dev Independent of outbox leaf consumption; prevents replaying the same TEE-approved withdrawal through
  ///      another outbox leaf/path.
  mapping(bytes32 withdrawalId => bool spent) public $isWithdrawalSpent;

  mapping(bytes32 withdrawalId => bool spent) public $isWithdrawalProverClaimSpent;

  mapping(uint256 epoch => mapping(uint256 leafId => bool claimed)) public $claimed;
  mapping(uint256 checkpointNumber => address prover) public $firstProver;

  mapping(bytes32 nullifier => bool spent) public $isRefundNullifierSpent;

  bool public override $frozen;
  uint256 public $freezeCheckpointNumber;
  uint256 public $freezeEpochNumber;
  bytes32 public $freezeArchive;

  /// @notice Freeze-epoch checkpoints covered by proofs at freeze time; the outbox root slot that commits only to
  ///         pre-freeze checkpoints, capping freeze-epoch withdrawal consume depth and prover-claim membership.
  uint256 public $freezeCheckpointCount;

  event Frozen(
    uint256 indexed checkpointNumber, uint256 indexed epochNumber, bytes32 archive, uint256 freezeCheckpointCount
  );

  /// @notice `amount` is the net amount sent to l2, the received amount minus the FPC funding cut (if any).
  event Deposit(bytes32 indexed recipientCommitment, uint256 amount, bytes32 key, uint256 index);

  /// @notice `amount` is net — gross withdrawal minus the tips and the FPC funding cut.
  event WithdrawFromAztec(address indexed recipient, uint256 amount);

  event TipReleased(address indexed to, uint256 amount);
  event FirstProverRecorded(uint256 indexed checkpointNumber, address indexed prover);

  struct RefundVerifiers {
    IVerifier frozenNotes;
    IVerifier frozenDeposit;
    IVerifier unprocessedDeposit;
  }

  /// @dev Grouped so the constructor ABI decoder stays within stack limits.
  struct FpcFunding {
    address funder;
    uint256 cut;
  }

  constructor(
    FpcFunding memory _fpcFunding,
    ITeeRegistry _teeRegistry,
    bytes32 _l2Token,
    IERC20 _underlying,
    IRegistry _registry,
    uint256 _rollupVersion,
    RefundVerifiers memory _verifiers,
    uint256 _rate,
    uint256 _globalLimit
  ) Caps(_rate, _globalLimit) {
    uint256 registryVersion = _teeRegistry.ROLLUP_VERSION();
    require(
      registryVersion == _rollupVersion, Errors.OxidePortal__TeeRegistryVersionMismatch(_rollupVersion, registryVersion)
    );
    require(_l2Token != bytes32(0), Errors.OxidePortal__ZeroL2Token());
    FPC_FUNDER = _fpcFunding.funder;
    FPC_FUNDING_CUT = _fpcFunding.cut;
    TEE_REGISTRY = _teeRegistry;
    L2_TOKEN = _l2Token;
    UNDERLYING = _underlying;
    REGISTRY = _registry;
    ROLLUP_VERSION = _rollupVersion;
    IRollup rollup = IRollup(address(_registry.getRollup(_rollupVersion)));
    ROLLUP = rollup;
    INBOX = rollup.getInbox();
    OUTBOX = rollup.getOutbox();
    FROZEN_NOTES_REFUND_VERIFIER = _verifiers.frozenNotes;
    FROZEN_DEPOSIT_REFUND_VERIFIER = _verifiers.frozenDeposit;
    UNPROCESSED_DEPOSIT_REFUND_VERIFIER = _verifiers.unprocessedDeposit;
  }

  /**
   * @notice Deposit `amount` to aztec for a recipient hidden in `_recipientCommitment`. The FPC funding cut is
   *         skimmed to `FPC_FUNDER`, so the L2-credited amount is `_amount - FPC_FUNDING_CUT`.
   */
  function deposit(bytes32 _recipientCommitment, uint256 _amount)
    external
    override(IOxidePortalDeposit)
    returns (bytes32 key, uint256 index, uint256 creditedAmount)
  {
    require(!$frozen, Errors.OxidePortal__FrozenPortal());
    require(_recipientCommitment != bytes32(0), Errors.OxidePortal__ZeroRecipientCommitment());
    require(_amount > FPC_FUNDING_CUT, Errors.OxidePortal__AmountNotAboveFpcFundingCut());
    require(_amount <= type(uint128).max, Errors.OxidePortal__AmountTooLarge());
    creditedAmount = _amount - FPC_FUNDING_CUT;
    _markUsage(creditedAmount);

    bytes32 contentHash = Hash.sha256ToField(abi.encodeWithSignature("deposit(uint256)", creditedAmount));

    UNDERLYING.safeTransferFrom(msg.sender, address(this), _amount);
    if (FPC_FUNDING_CUT > 0) {
      UNDERLYING.safeTransfer(FPC_FUNDER, FPC_FUNDING_CUT);
    }

    (key, index) = INBOX.sendL2Message(
      DataStructures.L2Actor({actor: L2_TOKEN, version: ROLLUP_VERSION}), contentHash, _recipientCommitment
    );

    emit Deposit(_recipientCommitment, creditedAmount, key, index);
  }

  /**
   * @notice Consume an L2 -> L1 withdrawal message and release escrowed tokens.
   * @dev The TEE finalization digest binds an archive root containing the L2 operation anchor. The root is derived
   *      from `_checkpointNumber` via `archiveAt`, which must be a proven checkpoint whose archive contains the burn.
   *      Membership and leaf consumption rest on `OUTBOX.consume`, which requires the burn epoch to be proven.
   */
  function withdraw(IOxidePortal.WithdrawArgs calldata _args) external override(IOxidePortal) {
    _enforceFreezeGate(_args.checkpointNumber, _args.epochNumber, _args.numCheckpointsInEpoch);
    require(!$isWithdrawalSpent[_args.withdrawalId], Errors.OxidePortal__WithdrawalAlreadyClaimed());
    $isWithdrawalSpent[_args.withdrawalId] = true;
    _enforceTxCap(_args.content.amount);

    DataStructures.L2ToL1Msg memory message = _buildWithdrawalMessage(_args.content);

    bytes32 archiveRoot = ROLLUP.archiveAt(_args.checkpointNumber);
    require(archiveRoot != bytes32(0), Errors.OxidePortal__UnknownCheckpoint());
    // The signature anchors a proven archive; a proposed checkpoint could still be pruned.
    require(_args.checkpointNumber <= ROLLUP.getProvenCheckpointNumber(), Errors.OxidePortal__UnprovenCheckpoint());

    bytes32 messageHash = Hash.sha256ToField(message);
    _validateWithdrawalTeeSignature(archiveRoot, _args.withdrawalId, messageHash, _args.teeSignature);

    OUTBOX.consume(message, Epoch.wrap(_args.epochNumber), _args.numCheckpointsInEpoch, _args.leafIndex, _args.path);

    uint256 netAfterTips = _args.content.amount - _args.content.processorTip - _args.content.proverTip;
    uint256 fpcCut = _fpcFundingCutOn(netAfterTips);
    uint256 recipientAmount = netAfterTips - fpcCut;
    if (fpcCut > 0) {
      UNDERLYING.safeTransfer(FPC_FUNDER, fpcCut);
    }
    UNDERLYING.safeTransfer(_args.content.recipient, recipientAmount);
    if (_args.content.processorTip > 0) {
      UNDERLYING.safeTransfer(msg.sender, _args.content.processorTip);
    }

    emit WithdrawFromAztec(_args.content.recipient, recipientAmount);
  }

  /// @dev Capped by the net amount — the L2->L1 message is fixed, so reverting would strand the withdrawal. Zero
  ///      once frozen.
  function _fpcFundingCutOn(uint256 _netAfterTips) internal view returns (uint256) {
    // This is the second time we SLOAD this value in `withdraw`. TODO: Consider restructuring the function.
    if ($frozen) {
      return 0;
    }
    return FPC_FUNDING_CUT < _netAfterTips ? FPC_FUNDING_CUT : _netAfterTips;
  }

  /// @dev Freeze boundary for withdrawal finalization and prover claims.
  ///      `_anchorCheckpoint` is the checkpoint whose archive root the TEE signature is verified against.
  ///      `_numCheckpointsInEpoch` is the outbox proof depth for the given `epochNumber`.
  function _enforceFreezeGate(uint256 _anchorCheckpoint, uint256 _epochNumber, uint256 _numCheckpointsInEpoch)
    internal
    view
  {
    if ($frozen) {
      require(_anchorCheckpoint <= $freezeCheckpointNumber, Errors.OxidePortal__CheckpointPastFreeze());
      require(_epochNumber <= $freezeEpochNumber, Errors.OxidePortal__EpochPastFreeze());
      if (_epochNumber == $freezeEpochNumber) {
        require(_numCheckpointsInEpoch <= $freezeCheckpointCount, Errors.OxidePortal__ProofDepthPastFreeze());
      }
    }
  }

  /**
   * @notice Freeze normal portal operation and snapshot the old rollup's proven outbox boundary.
   * @dev Permissionless, but only once the old rollup is no longer canonical.
   */
  function freeze() external override(IOxidePortal) {
    require(!$frozen, Errors.OxidePortal__AlreadyFrozen());

    IHaveVersion canonicalRollup = REGISTRY.getCanonicalRollup();
    require(address(canonicalRollup) != address(ROLLUP), Errors.OxidePortal__RollupStillCanonical());

    uint256 checkpointNumber = ROLLUP.getProvenCheckpointNumber();
    bytes32 archiveRoot = ROLLUP.archiveAt(checkpointNumber);
    require(archiveRoot != bytes32(0), Errors.OxidePortal__UnknownCheckpoint());

    uint256 epochNumber = Epoch.unwrap(ROLLUP.getEpochForCheckpoint(checkpointNumber));

    // Deepest non-zero outbox slot for the freeze epoch is the number of checkpoints proven at freeze.
    bytes32[MAX_CHECKPOINTS_PER_EPOCH] memory roots = OUTBOX.getRoots(Epoch.wrap(epochNumber));
    uint256 freezeCheckpointCount = 0;
    for (uint256 i = MAX_CHECKPOINTS_PER_EPOCH; i > 0; i--) {
      if (roots[i - 1] != bytes32(0)) {
        freezeCheckpointCount = i;
        break;
      }
    }

    $frozen = true;
    $freezeCheckpointNumber = checkpointNumber;
    $freezeEpochNumber = epochNumber;
    $freezeArchive = archiveRoot;
    $freezeCheckpointCount = freezeCheckpointCount;

    emit Frozen(checkpointNumber, epochNumber, archiveRoot, freezeCheckpointCount);
  }

  /**
   * @notice Refund notes that were not spend before rollup freeze.
   */
  function refundFrozenNotes(IOxidePortal.RefundFrozenNotesArgs calldata _args) external override(IOxidePortal) {
    require($frozen, Errors.OxidePortal__NotFrozen());
    require(_args.nullifiers.length > 0, Errors.OxidePortal__EmptyFrozenNotesRefundNullifiers());
    require(
      _args.nullifiers.length <= OxideConstants.MAX_FROZEN_NOTES_PER_REFUND,
      Errors.OxidePortal__TooManyFrozenNotesRefundNullifiers(_args.nullifiers.length)
    );
    _enforceTxCap(_args.amount);

    bytes32[] memory publicInputs = new bytes32[](OxideConstants.FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(ROLLUP_VERSION);
    publicInputs[2] = bytes32(uint256(uint160(address(this))));
    publicInputs[3] = L2_TOKEN;
    publicInputs[4] = $freezeArchive;
    publicInputs[5] = bytes32(_args.amount);
    publicInputs[6] = bytes32(_args.processorTip);
    publicInputs[7] = bytes32(uint256(uint160(_args.recipient)));

    for (uint256 i = 0; i < _args.nullifiers.length; i++) {
      bytes32 nullifier = _args.nullifiers[i];
      require(nullifier != bytes32(0), Errors.OxidePortal__ZeroRefundNullifier());
      publicInputs[i + 8] = nullifier;
      require(!$isRefundNullifierSpent[nullifier], Errors.OxidePortal__RefundNullifierAlreadySpent(nullifier));
      $isRefundNullifierSpent[nullifier] = true;
    }

    bytes32 finalDigest = sha256(abi.encodePacked(OxideConstants.TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND, publicInputs));
    address signer = ECDSA.recover(finalDigest, _args.teeSignature);
    _assertRegisteredTee(signer);

    require(
      FROZEN_NOTES_REFUND_VERIFIER.verify(_args.proof, publicInputs),
      Errors.OxidePortal__InvalidFrozenNotesRefundProof()
    );

    uint256 recipientAmount = _args.amount - _args.processorTip;
    UNDERLYING.safeTransfer(_args.recipient, recipientAmount);
    if (_args.processorTip > 0) {
      UNDERLYING.safeTransfer(msg.sender, _args.processorTip);
    }

    emit WithdrawFromAztec(_args.recipient, recipientAmount);
  }

  /**
   * @notice Refund an L1 deposit whose L1->L2 message was never spent on L2 before the portal froze.
   * @dev Public inputs are encoded for the Noir verifier as
   *      `[chain_id, rollup_version, l2_portal, archive, amount, recipient, siloed_nullifier]`.
   *      One deposit per proof (the circuit is bound to a single message). `_siloedNullifier` is the
   *      L2 nullifier `consume_l1_to_l2_message` would emit for this deposit; marking it spent in
   *      `$isRefundNullifierSpent` prevents the same frozen deposit from being refunded twice.
   */
  function refundFrozenDeposit(IOxidePortal.RefundFrozenDepositArgs calldata _args) external override(IOxidePortal) {
    require($frozen, Errors.OxidePortal__NotFrozen());
    require(_args.siloedNullifier != bytes32(0), Errors.OxidePortal__ZeroRefundNullifier());
    require(
      !$isRefundNullifierSpent[_args.siloedNullifier],
      Errors.OxidePortal__RefundNullifierAlreadySpent(_args.siloedNullifier)
    );
    $isRefundNullifierSpent[_args.siloedNullifier] = true;
    _enforceTxCap(_args.amount);

    bytes32[] memory publicInputs = new bytes32[](OxideConstants.FROZEN_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(ROLLUP_VERSION);
    publicInputs[2] = bytes32(uint256(uint160(address(this))));
    publicInputs[3] = $freezeArchive;
    publicInputs[4] = bytes32(_args.amount);
    publicInputs[5] = bytes32(_args.processorTip);
    publicInputs[6] = bytes32(uint256(uint160(_args.recipient)));
    publicInputs[7] = _args.siloedNullifier;

    bytes32 finalDigest = sha256(abi.encodePacked(OxideConstants.TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND, publicInputs));
    address signer = ECDSA.recover(finalDigest, _args.teeSignature);
    _assertRegisteredTee(signer);

    require(
      FROZEN_DEPOSIT_REFUND_VERIFIER.verify(_args.proof, publicInputs),
      Errors.OxidePortal__InvalidFrozenDepositRefundProof()
    );

    uint256 recipientAmount = _args.amount - _args.processorTip;
    UNDERLYING.safeTransfer(_args.recipient, recipientAmount);
    if (_args.processorTip > 0) {
      UNDERLYING.safeTransfer(msg.sender, _args.processorTip);
    }

    emit WithdrawFromAztec(_args.recipient, recipientAmount);
  }

  function refundUnprocessedDeposit(IOxidePortal.RefundUnprocessedDepositArgs calldata _args)
    external
    override(IOxidePortal)
  {
    require($frozen, Errors.OxidePortal__NotFrozen());
    require(_args.siloedNullifier != bytes32(0), Errors.OxidePortal__ZeroRefundNullifier());
    require(
      !$isRefundNullifierSpent[_args.siloedNullifier],
      Errors.OxidePortal__RefundNullifierAlreadySpent(_args.siloedNullifier)
    );
    _enforceTxCap(_args.amount);

    // Verify the message landed in the Inbox.
    _verifyInboxMembership(_args.messageHash, _args.messageLeafIndex, _args.inboxSiblingPath);

    // In the circuit we verify:
    // 1. the message was not processed before the rollup got frozen,
    // 2. the owner of the funds initiated the withdrawal (by verifying a signature,
    // 3. the in-circuit computed nullifier matches the input value.
    bytes32[] memory publicInputs = new bytes32[](OxideConstants.UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(ROLLUP_VERSION);
    publicInputs[2] = bytes32(uint256(uint160(address(this))));
    publicInputs[3] = $freezeArchive;
    publicInputs[4] = bytes32(_args.amount);
    publicInputs[5] = bytes32(_args.processorTip);
    publicInputs[6] = bytes32(uint256(uint160(_args.recipient)));
    publicInputs[7] = _args.messageHash;
    publicInputs[8] = bytes32(_args.messageLeafIndex);
    publicInputs[9] = _args.siloedNullifier;
    require(
      UNPROCESSED_DEPOSIT_REFUND_VERIFIER.verify(_args.proof, publicInputs),
      Errors.OxidePortal__InvalidUnprocessedDepositRefundProof()
    );

    _validateUnprocessedDepositRefundTeeSignature(publicInputs, _args.teeSignature);

    // All the checks passed so we add the message nullifier to the nullifier set and transfer the funds.
    $isRefundNullifierSpent[_args.siloedNullifier] = true;

    uint256 recipientAmount = _args.amount - _args.processorTip;
    UNDERLYING.safeTransfer(_args.recipient, recipientAmount);
    if (_args.processorTip > 0) {
      UNDERLYING.safeTransfer(msg.sender, _args.processorTip);
    }

    emit WithdrawFromAztec(_args.recipient, recipientAmount);
  }

  function _verifyInboxMembership(
    bytes32 _messageHash,
    uint256 _messageLeafIndex,
    bytes32[] calldata _inboxSiblingPath
  ) internal view {
    uint256 subtreeSize = 1 << Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT;
    uint256 checkpointNumber = (_messageLeafIndex / subtreeSize) + Constants.INITIAL_CHECKPOINT_NUMBER;
    MerkleLib.verifyMembership(
      _inboxSiblingPath, _messageHash, _messageLeafIndex % subtreeSize, INBOX.getRoot(checkpointNumber)
    );
  }

  function _validateUnprocessedDepositRefundTeeSignature(bytes32[] memory _publicInputs, bytes calldata _teeSignature)
    internal
    view
  {
    bytes32 finalDigest =
      sha256(abi.encodePacked(OxideConstants.TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND, _publicInputs));
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertRegisteredTee(signer);
  }

  function claimProverTips(IProverSubsidyManager _subsidyManager, IOxidePortal.ProverTipClaim[] calldata _claims)
    external
    nonReentrant
    returns (uint256 totalSubsidy)
  {
    require(address(_subsidyManager) != address(0), Errors.OxidePortal__InvalidProver());
    uint256 totalTip;
    ProverClaimLib.ChainEnv memory chainEnv = _chainEnv();
    for (uint256 i = 0; i < _claims.length; i++) {
      IOxidePortal.ProverClaimArgs calldata claimArgs = _claims[i].args;
      ProverClaimLib.ProverClaim calldata proof = _claims[i].proof;
      bytes32 messageContent = _consumeWithdrawProverClaim(claimArgs, proof);
      ProverClaimLib.verify(msg.sender, proof, messageContent, chainEnv, $claimed, $firstProver);
      totalTip += claimArgs.content.proverTip;
    }
    totalSubsidy = _subsidyManager.batchProverSubsidy(_claims.length);
    if (totalTip > 0) {
      UNDERLYING.safeTransfer(msg.sender, totalTip);
      emit TipReleased(msg.sender, totalTip);
    }
    if (totalSubsidy > 0) {
      _subsidyManager.release(UNDERLYING, totalSubsidy, msg.sender);
    }
  }

  function _consumeWithdrawProverClaim(
    IOxidePortal.ProverClaimArgs calldata _args,
    ProverClaimLib.ProverClaim calldata _proof
  ) internal returns (bytes32 messageContent) {
    bytes32 messageHash = Hash.sha256ToField(_buildWithdrawalMessage(_args.content));
    // Claims don't consume, so the freeze depth cap is on the claimed proof length: the claim
    // verifies outbox membership under the root at `_proof.proofLength`.
    _enforceFreezeGate(_args.checkpointNumber, _proof.epochNumber, _proof.proofLength);

    require(
      !$isWithdrawalProverClaimSpent[_args.withdrawalId],
      Errors.OxidePortal__WithdrawalProverClaimAlreadyMade(_args.withdrawalId)
    );
    $isWithdrawalProverClaimSpent[_args.withdrawalId] = true;

    bytes32 archiveRoot = ROLLUP.archiveAt(_args.checkpointNumber);
    require(archiveRoot != bytes32(0), Errors.OxidePortal__UnknownCheckpoint());
    // The signature anchors a proven archive; a proposed checkpoint could still be pruned.
    require(_args.checkpointNumber <= ROLLUP.getProvenCheckpointNumber(), Errors.OxidePortal__UnprovenCheckpoint());
    _validateWithdrawalTeeSignature(archiveRoot, _args.withdrawalId, messageHash, _args.teeSignature);

    messageContent = _withdrawalContentHash(_args.content);
  }

  function prepareFirstProver(uint256 _checkpointNumber, address _prover) external {
    require(_prover != address(0), Errors.OxidePortal__InvalidProver());
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven < _checkpointNumber, Errors.OxidePortal__CheckpointAlreadyProven(_checkpointNumber, proven));
    bytes32 slot = _computeFirstProverSlot(_checkpointNumber, _prover);
    assembly {
      tstore(slot, 1)
    }
  }

  function recordFirstProver(uint256 _checkpointNumber, uint256 _proofLength, address _prover) external {
    bytes32 slot = _computeFirstProverSlot(_checkpointNumber, _prover);
    uint256 prepared;
    assembly {
      prepared := tload(slot)
    }
    require(prepared == 1, Errors.OxidePortal__FirstProverNotPrepared(_checkpointNumber, _prover));
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven == _checkpointNumber, Errors.OxidePortal__CheckpointNotJustProven(_checkpointNumber, proven));
    address existing = $firstProver[_checkpointNumber];
    require(existing == address(0), Errors.OxidePortal__FirstProverAlreadyRecorded(_checkpointNumber, existing));
    require(
      _proofLength > 0 && _proofLength <= _checkpointNumber,
      Errors.OxidePortal__InvalidProofLengthForCheckpoint(_checkpointNumber, _proofLength)
    );
    uint256 epochNumber = Epoch.unwrap(ROLLUP.getEpochForCheckpoint(_checkpointNumber));
    uint256 firstCheckpointInEpoch = _checkpointNumber - _proofLength + 1;
    ProverClaimLib.assertFirstCheckpointInEpoch(ROLLUP, _checkpointNumber, epochNumber, firstCheckpointInEpoch);
    require(
      ROLLUP.getHasSubmitted(Epoch.wrap(epochNumber), _proofLength, _prover),
      Errors.OxidePortal__ProverDidNotSubmit(_prover, epochNumber, _proofLength)
    );
    $firstProver[_checkpointNumber] = _prover;
    emit FirstProverRecorded(_checkpointNumber, _prover);
  }

  function _chainEnv() internal view returns (ProverClaimLib.ChainEnv memory) {
    return ProverClaimLib.ChainEnv({
      rollup: ROLLUP, outbox: OUTBOX, rollupVersion: ROLLUP_VERSION, l2Portal: L2_TOKEN, portal: address(this)
    });
  }

  function _computeFirstProverSlot(uint256 _checkpointNumber, address _prover) internal pure returns (bytes32) {
    return keccak256(abi.encode("OxidePortal.firstProverSlot", _checkpointNumber, _prover));
  }

  function _enforceTxCap(uint256 _amount) internal pure {
    require(_amount <= OxideConstants.TX_AMOUNT_CAP, Errors.Caps__TxLimitSurpassed());
  }

  /// @dev Reverts with `UnregisteredTEE` for a signer `TEE_REGISTRY` does not know.
  function _assertRegisteredTee(address _tee) internal view {
    require(TEE_REGISTRY.isRegisteredTee(_tee), Errors.OxidePortal__UnregisteredTEE());
  }

  function _buildWithdrawalMessage(WithdrawContent memory _content)
    internal
    view
    returns (DataStructures.L2ToL1Msg memory)
  {
    return DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: L2_TOKEN, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
      content: _withdrawalContentHash(_content)
    });
  }

  function _withdrawalContentHash(WithdrawContent memory _content) internal pure returns (bytes32) {
    return Hash.sha256ToField(
      abi.encodeWithSignature(
        "tippedWithdraw(address,uint256,uint256,uint256,uint256)",
        _content.recipient,
        _content.amount,
        _content.processorTip,
        _content.proverTip,
        _content.randomness
      )
    );
  }

  function _validateWithdrawalTeeSignature(
    bytes32 _archiveRoot,
    bytes32 _withdrawalId,
    bytes32 _messageHash,
    bytes calldata _teeSignature
  ) internal view {
    bytes32 finalDigest = sha256(
      abi.encodePacked(OxideConstants.TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED, _archiveRoot, _withdrawalId, _messageHash)
    );
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertRegisteredTee(signer);
  }
}
