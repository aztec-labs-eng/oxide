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
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@oz/utils/cryptography/ECDSA.sol";
import {Caps} from "./Caps.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "./interfaces/IOxidePortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {Decoder} from "./lib/Decoder.sol";
import {INitroValidator, TEERegistrationLib} from "./lib/TEERegistrationLib.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@core/lib/Errors.sol";

/**
 * @title OxidePortal
 * @notice Holds one ERC20 on L1 and moves it in and out of Aztec. A deposit escrows tokens and credits a hidden
 *         recipient on L2. A withdrawal pays out against an L2->L1 message that an attested TEE has signed.
 *         Freezing the portal stops both and opens the refund routes instead.
 * @dev Paying out a withdrawal takes two independent things: the rollup's own proof that the message exists, and a
 *      TEE signature over the archive root the burn is in.
 */
contract OxidePortal is Caps, Ownable, IOxidePortal {
  using SafeERC20 for IERC20;

  /// @notice How stale a Nitro attestation may be and still be accepted by `registerTee`.
  uint256 public constant TEE_ATTESTATION_MAX_AGE = 1 hours;

  /// @notice The single token this portal escrows.
  IERC20 public immutable UNDERLYING;

  IInbox public immutable INBOX;
  IOutbox public immutable OUTBOX;
  IRollup public immutable ROLLUP;
  IRegistry public immutable REGISTRY;

  IVerifier public immutable FROZEN_NOTES_REFUND_VERIFIER;
  IVerifier public immutable FROZEN_DEPOSIT_REFUND_VERIFIER;
  IVerifier public immutable UNPROCESSED_DEPOSIT_REFUND_VERIFIER;

  ICertManager public immutable TEE_CERT_MANAGER;
  INitroValidator public immutable TEE_NITRO_VALIDATOR;

  /// @notice Version of the rollup this portal is bound to, as registered in the Aztec registry.
  uint256 public immutable ROLLUP_VERSION;

  /// @notice Reward Pool authorised to submit tipped withdrawals and to drain accrued processor and prover tips.
  address public immutable POOL;

  /// @notice Receives the FPC funding cut skimmed from deposits and non-frozen withdrawals.
  address public immutable FPC_FUNDER;

  /// @notice Flat cut in underlying units taken from each deposit and non-frozen withdrawal.
  uint256 public immutable FPC_FUNDING_CUT;

  /// @notice Registered TEEs, keyed by the address derived from the enclave's signing key.
  mapping(address tee => TEERegistrationLib.TEEBinding binding) public $teeBindings;

  /// @notice Enclave images allowed to register, as `keccak256(PCR0 bytes)`.
  mapping(bytes32 pcr0Hash => bool approved) public $approvedTeePcr0;

  /// @notice The L2 portal this one is paired with. Set once by `initialize`.
  bytes32 public $l2Portal;

  /// @notice Whether `initialize` has run.
  bool public $initialized;

  /// @notice Withdrawals already paid out, by withdrawal id.
  /// @dev Separate from outbox leaf consumption, so the same TEE-signed withdrawal cannot be replayed through a
  ///      different leaf or path.
  mapping(bytes32 withdrawalId => bool spent) public $isWithdrawalSpent;

  /// @notice Withdrawals a prover has already claimed against, by withdrawal id.
  mapping(bytes32 withdrawalId => bool spent) public $isWithdrawalProverClaimSpent;

  /// @notice Nullifiers spent by the refund routes. One nullifier refunds once.
  mapping(bytes32 nullifier => bool spent) public $isRefundNullifierSpent;

  /// @inheritdoc ITippedPortal
  bool public override $frozen;

  /// @notice Last proven checkpoint at the moment of the freeze.
  uint256 public $freezeCheckpointNumber;

  /// @notice Epoch that checkpoint belongs to.
  uint256 public $freezeEpochNumber;

  /// @notice Archive root at that checkpoint. Refund proofs are verified against it.
  bytes32 public $freezeArchive;

  /// @notice Number of freeze-epoch checkpoints that were proven at freeze time.
  /// @dev Identifies the outbox root slot committing only to pre-freeze checkpoints, which caps how deep a
  ///      freeze-epoch withdrawal or prover claim may prove.
  uint256 public $freezeCheckpointCount;

  /// @notice Emitted when the portal is paired with its L2 counterpart.
  /// @param l2Portal Address of the L2 portal.
  event Initialized(bytes32 l2Portal);

  /// @notice Emitted when the portal freezes.
  /// @param checkpointNumber Last proven checkpoint.
  /// @param epochNumber Epoch of that checkpoint.
  /// @param archive Archive root refund proofs are checked against.
  /// @param freezeCheckpointCount Proven checkpoints in the freeze epoch.
  event Frozen(
    uint256 indexed checkpointNumber, uint256 indexed epochNumber, bytes32 archive, uint256 freezeCheckpointCount
  );

  /// @notice Emitted when tokens are escrowed for Aztec.
  /// @param recipientCommitment Secret hash the L2 recipient redeems under.
  /// @param amount Amount credited on L2, i.e. after the FPC funding cut.
  /// @param key Inbox message key.
  /// @param index Leaf index of the message.
  event Deposit(bytes32 indexed recipientCommitment, uint256 amount, bytes32 key, uint256 index);

  /// @notice Emitted when a withdrawal or refund pays out.
  /// @param recipient Who was paid.
  /// @param amount Amount paid, i.e. after tips and the FPC funding cut.
  event WithdrawFromAztec(address indexed recipient, uint256 amount);

  /// @notice Emitted when the Pool drains accrued tips.
  /// @param to Recipient of the tips.
  /// @param amount Amount sent.
  event TipReleased(address indexed to, uint256 amount);

  /// @notice Noir verifiers for the three refund routes.
  struct RefundVerifiers {
    IVerifier frozenNotes;
    IVerifier frozenDeposit;
    IVerifier unprocessedDeposit;
  }

  /// @notice Who receives the FPC funding cut, and how large it is.
  /// @dev Grouped so the constructor ABI decoder stays within stack limits.
  struct FpcFunding {
    address funder;
    uint256 cut;
  }

  /// @param _owner Address that may approve enclave images and freeze the portal.
  /// @param _pool Reward Pool allowed to process tipped operations and drain tips.
  /// @param _fpcFunding Recipient and size of the flat cut taken from deposits and withdrawals.
  /// @param _certManager Cache of verified AWS Nitro certificates.
  /// @param _nitroValidator Attestation parser and signature verifier.
  /// @param _underlying Token to escrow.
  /// @param _registry Aztec registry the rollup is looked up in.
  /// @param _rollupVersion Version of the rollup to bind to.
  /// @param _verifiers Noir verifiers for the refund routes.
  /// @param _rate Allowance refilled per second (see `Caps`).
  /// @param _globalLimit Ceiling of that allowance.
  constructor(
    address _owner,
    address _pool,
    FpcFunding memory _fpcFunding,
    ICertManager _certManager,
    INitroValidator _nitroValidator,
    IERC20 _underlying,
    IRegistry _registry,
    uint256 _rollupVersion,
    RefundVerifiers memory _verifiers,
    uint256 _rate,
    uint256 _globalLimit
  ) Caps(_rate, _globalLimit) Ownable(_owner) {
    POOL = _pool;
    FPC_FUNDER = _fpcFunding.funder;
    FPC_FUNDING_CUT = _fpcFunding.cut;
    TEE_CERT_MANAGER = _certManager;
    TEE_NITRO_VALIDATOR = _nitroValidator;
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

  /// @inheritdoc IOxidePortal
  function approveTeePcr0(bytes32 _pcr0Hash) external override(IOxidePortal) onlyOwner {
    TEERegistrationLib.approvePcr0($approvedTeePcr0, _pcr0Hash);
  }

  /// @inheritdoc IOxidePortal
  function verifyTeeCACert(bytes calldata _cert, bytes32 _parentCertHash)
    external
    override(IOxidePortal)
    returns (bytes32 certHash)
  {
    return TEERegistrationLib.verifyCACert(TEE_CERT_MANAGER, _cert, _parentCertHash);
  }

  /// @inheritdoc IOxidePortal
  /// @dev Caching the leaf lets the `verifyCertBundle` walk inside `registerTee` short-circuit and skip one P-384
  ///      verify, worth roughly 9M gas on Ethereum.
  function verifyTeeClientCert(bytes calldata _cert, bytes32 _parentCertHash)
    external
    override(IOxidePortal)
    returns (bytes32 certHash)
  {
    return TEERegistrationLib.verifyClientCert(TEE_CERT_MANAGER, _cert, _parentCertHash);
  }

  /// @inheritdoc IOxidePortal
  /// @dev Hashing and signature checking are separate transactions because neither fits alongside the other: under
  ///      EIP-7883 SHA-384 over a 3-5KB attestation costs ~6-10M gas and the P-384 verify another ~11.5M, against a
  ///      ~16.78M per-transaction limit.
  function verifyTeeAttestationHash(bytes calldata _attestationTbs)
    external
    override(IOxidePortal)
    returns (bytes32 attestationTbsKeccak)
  {
    return TEERegistrationLib.verifyAttestationHash(TEE_NITRO_VALIDATOR, _attestationTbs);
  }

  /// @inheritdoc IOxidePortal
  function verifyTeeAttestationSig(bytes32 _attestationTbsKeccak, bytes calldata _signature, bytes32 _leafCertHash)
    external
    override(IOxidePortal)
  {
    TEERegistrationLib.verifyAttestationSig(TEE_NITRO_VALIDATOR, _attestationTbsKeccak, _signature, _leafCertHash);
  }

  /// @inheritdoc IOxidePortal
  /// @dev The portal owns the storage and the immutables; `TEERegistrationLib.registerTee` does the work.
  function registerTee(
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    bytes32 _teePubKeyX,
    bytes32 _teePubKeyY,
    bytes32 _encPubKeyX,
    bytes32 _encPubKeyY
  ) external override(IOxidePortal) returns (bytes32 key, uint256 index) {
    require($initialized, Errors.OxidePortal__Uninitialized());
    TEERegistrationLib.TEEKeys memory keys = TEERegistrationLib.TEEKeys({
      pubKeyX: _teePubKeyX, pubKeyY: _teePubKeyY, encPubKeyX: _encPubKeyX, encPubKeyY: _encPubKeyY
    });
    (, key, index) = TEERegistrationLib.registerTee(
      _attestationTbs, _signature, $approvedTeePcr0, $teeBindings, _portalContext(), keys
    );
  }

  /// @dev Gathers what the registration lib needs from storage and immutables. Split out to keep `registerTee`'s
  ///      stack frame within solc's limits.
  function _portalContext() internal view returns (TEERegistrationLib.PortalContext memory) {
    return TEERegistrationLib.PortalContext({
      validator: TEE_NITRO_VALIDATOR,
      inbox: INBOX,
      l2Portal: $l2Portal,
      rollupVersion: ROLLUP_VERSION,
      constantSecretHash: OxideConstants.PORTAL_CONSTANT_SECRET_HASH,
      maxAttestationAge: TEE_ATTESTATION_MAX_AGE
    });
  }

  /// @inheritdoc IOxidePortal
  function initialize(bytes32 _l2Portal) external override(IOxidePortal) onlyOwner {
    require(!$initialized, Errors.OxidePortal__AlreadyInitialized());
    require(_l2Portal != bytes32(0), Errors.OxidePortal__ZeroL2Portal());
    $l2Portal = _l2Portal;
    $initialized = true;
    emit Initialized(_l2Portal);
  }

  /// @inheritdoc ITippedPortal
  function L2_PORTAL() external view override(ITippedPortal) returns (bytes32) {
    return $l2Portal;
  }

  /// @inheritdoc IOxidePortalDeposit
  /// @dev The full `_amount` is pulled from the caller; the FPC funding cut is paid out on the spot and only the
  ///      remainder is announced to L2.
  function deposit(bytes32 _recipientCommitment, uint256 _amount)
    external
    override(IOxidePortalDeposit)
    returns (bytes32 key, uint256 index, uint256 creditedAmount)
  {
    require($initialized, Errors.OxidePortal__Uninitialized());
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
      DataStructures.L2Actor({actor: $l2Portal, version: ROLLUP_VERSION}), contentHash, _recipientCommitment
    );

    emit Deposit(_recipientCommitment, creditedAmount, key, index);
  }

  /// @inheritdoc IOxidePortal
  /// @dev The TEE signs over the archive root at `_args.checkpointNumber`, which must be proven and must contain
  ///      the burn. Membership of the message and its consumption are handled by `OUTBOX.consume`, which itself
  ///      requires the burn epoch to be proven.
  function withdraw(IOxidePortal.WithdrawArgs calldata _args) external override(IOxidePortal) {
    _enforceDirectCallRule(_args.content.processorTip);
    _runWithdraw(_args);
  }

  /// @dev Shared by `withdraw` and the Pool's `processWithdrawal`. The direct-call rule is applied by the external
  ///      entrypoints, so callers reach this only once it has been checked or deliberately bypassed by the Pool.
  /// @return netAfterTips Withdrawal amount less both tips, before the FPC funding cut.
  function _runWithdraw(IOxidePortal.WithdrawArgs calldata _args) internal returns (uint256 netAfterTips) {
    require($initialized, Errors.OxidePortal__Uninitialized());
    _enforceFreezeGate(_args.checkpointNumber, _args.epochNumber, _args.numCheckpointsInEpoch);
    require(!$isWithdrawalSpent[_args.withdrawalId], Errors.OxidePortal__WithdrawalAlreadyClaimed());
    $isWithdrawalSpent[_args.withdrawalId] = true;
    _enforceTxCap(_args.content.amount);

    DataStructures.L2ToL1Msg memory message = _buildWithdrawalMessage(_args.content);

    bytes32 archiveRoot = ROLLUP.archiveAt(_args.checkpointNumber);
    require(archiveRoot != bytes32(0), Errors.OxidePortal__UnknownCheckpoint());
    // A proposed checkpoint can still be pruned, so the signed archive must be a proven one.
    require(_args.checkpointNumber <= ROLLUP.getProvenCheckpointNumber(), Errors.OxidePortal__UnprovenCheckpoint());

    bytes32 messageHash = Hash.sha256ToField(message);
    _validateWithdrawalTeeSignature(archiveRoot, _args.withdrawalId, messageHash, _args.teeSignature);

    OUTBOX.consume(message, Epoch.wrap(_args.epochNumber), _args.numCheckpointsInEpoch, _args.leafIndex, _args.path);

    netAfterTips = _args.content.amount - _args.content.processorTip - _args.content.proverTip;
    uint256 fpcCut = _fpcFundingCutOn(netAfterTips);
    uint256 recipientAmount = netAfterTips - fpcCut;
    if (fpcCut > 0) {
      UNDERLYING.safeTransfer(FPC_FUNDER, fpcCut);
    }
    UNDERLYING.safeTransfer(_args.content.recipient, recipientAmount);

    emit WithdrawFromAztec(_args.content.recipient, recipientAmount);
  }

  /// @dev Zero once frozen, and never more than what is left after tips: the L2->L1 message is fixed, so charging
  ///      more than the withdrawal carries would strand it.
  function _fpcFundingCutOn(uint256 _netAfterTips) internal view returns (uint256) {
    if ($frozen) {
      return 0;
    }
    return FPC_FUNDING_CUT < _netAfterTips ? FPC_FUNDING_CUT : _netAfterTips;
  }

  /// @dev Once frozen, nothing may be finalised past the boundary the freeze snapshotted.
  /// @param _anchorCheckpoint Checkpoint whose archive root the TEE signature is verified against.
  /// @param _epochNumber Epoch the message was proven in.
  /// @param _numCheckpointsInEpoch Outbox proof depth used for that epoch.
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

  /// @inheritdoc IOxidePortal
  function freeze() external override(IOxidePortal) {
    require($initialized, Errors.OxidePortal__Uninitialized());
    require(!$frozen, Errors.OxidePortal__AlreadyFrozen());

    if (msg.sender != owner()) {
      IHaveVersion canonicalRollup = REGISTRY.getCanonicalRollup();
      require(address(canonicalRollup) != address(ROLLUP), Errors.OxidePortal__RollupStillCanonical());
    }

    uint256 checkpointNumber = ROLLUP.getProvenCheckpointNumber();
    bytes32 archiveRoot = ROLLUP.archiveAt(checkpointNumber);
    require(archiveRoot != bytes32(0), Errors.OxidePortal__UnknownCheckpoint());

    uint256 epochNumber = Epoch.unwrap(ROLLUP.getEpochForCheckpoint(checkpointNumber));

    // The deepest non-zero outbox slot for the freeze epoch is the number of checkpoints proven at freeze.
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

  /// @inheritdoc IOxidePortal
  function refundFrozenNotes(IOxidePortal.RefundFrozenNotesArgs calldata _args) external override(IOxidePortal) {
    _enforceDirectCallRule(_args.processorTip);
    _runRefundFrozenNotes(_args);
  }

  /// @dev Shared by `refundFrozenNotes` and the Pool's `processWithdrawal`. Public inputs to the Noir verifier are
  ///      `[chainId, rollupVersion, portal, l2Portal, freezeArchive, amount, processorTip, recipient, ...nullifiers]`.
  function _runRefundFrozenNotes(IOxidePortal.RefundFrozenNotesArgs calldata _args)
    internal
    returns (uint256 recipientAmount)
  {
    require($initialized, Errors.OxidePortal__Uninitialized());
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
    publicInputs[3] = $l2Portal;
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
    _assertTeeActive(signer);

    require(
      FROZEN_NOTES_REFUND_VERIFIER.verify(_args.proof, publicInputs),
      Errors.OxidePortal__InvalidFrozenNotesRefundProof()
    );

    // The tip stays in escrow for the Pool to drain via `release`.
    recipientAmount = _args.amount - _args.processorTip;
    UNDERLYING.safeTransfer(_args.recipient, recipientAmount);

    emit WithdrawFromAztec(_args.recipient, recipientAmount);
  }

  /// @inheritdoc IOxidePortal
  function refundFrozenDeposit(IOxidePortal.RefundFrozenDepositArgs calldata _args) external override(IOxidePortal) {
    _enforceDirectCallRule(_args.processorTip);
    _runRefundFrozenDeposit(_args);
  }

  /// @dev Shared by `refundFrozenDeposit` and the Pool's `processWithdrawal`. Public inputs to the Noir verifier
  ///      are `[chainId, rollupVersion, portal, freezeArchive, amount, processorTip, recipient, siloedNullifier]`.
  ///      One deposit per proof, since the circuit is bound to a single message.
  function _runRefundFrozenDeposit(IOxidePortal.RefundFrozenDepositArgs calldata _args)
    internal
    returns (uint256 recipientAmount)
  {
    require($initialized, Errors.OxidePortal__Uninitialized());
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
    _assertTeeActive(signer);

    require(
      FROZEN_DEPOSIT_REFUND_VERIFIER.verify(_args.proof, publicInputs),
      Errors.OxidePortal__InvalidFrozenDepositRefundProof()
    );

    recipientAmount = _args.amount - _args.processorTip;
    UNDERLYING.safeTransfer(_args.recipient, recipientAmount);

    emit WithdrawFromAztec(_args.recipient, recipientAmount);
  }

  /// @inheritdoc IOxidePortal
  function refundUnprocessedDeposit(IOxidePortal.RefundUnprocessedDepositArgs calldata _args)
    external
    override(IOxidePortal)
  {
    _enforceDirectCallRule(_args.processorTip);
    _runRefundUnprocessedDeposit(_args);
  }

  /// @dev Shared by `refundUnprocessedDeposit` and the Pool's `processWithdrawal`. The circuit proves that the
  ///      message was still unprocessed at the freeze, that the owner of the funds asked for the refund, and that
  ///      the nullifier passed in is the one it computes. Public inputs are `[chainId, rollupVersion, portal,
  ///      freezeArchive, amount, processorTip, recipient, messageHash, messageLeafIndex, siloedNullifier]`.
  function _runRefundUnprocessedDeposit(IOxidePortal.RefundUnprocessedDepositArgs calldata _args)
    internal
    returns (uint256 recipientAmount)
  {
    require($initialized, Errors.OxidePortal__Uninitialized());
    require($frozen, Errors.OxidePortal__NotFrozen());
    require(_args.siloedNullifier != bytes32(0), Errors.OxidePortal__ZeroRefundNullifier());
    require(
      !$isRefundNullifierSpent[_args.siloedNullifier],
      Errors.OxidePortal__RefundNullifierAlreadySpent(_args.siloedNullifier)
    );
    _enforceTxCap(_args.amount);

    _verifyInboxMembership(_args.messageHash, _args.messageLeafIndex, _args.inboxSiblingPath);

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

    $isRefundNullifierSpent[_args.siloedNullifier] = true;

    recipientAmount = _args.amount - _args.processorTip;
    UNDERLYING.safeTransfer(_args.recipient, recipientAmount);

    emit WithdrawFromAztec(_args.recipient, recipientAmount);
  }

  /// @dev Proves the deposit message sits in the inbox subtree of the checkpoint its leaf index falls in.
  /// @param _messageHash Hash of the L1->L2 message.
  /// @param _messageLeafIndex Global leaf index of the message.
  /// @param _inboxSiblingPath Sibling path within the checkpoint's subtree.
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

  /// @dev Recovers the signer over the refund's public inputs and requires it to be a registered TEE.
  function _validateUnprocessedDepositRefundTeeSignature(bytes32[] memory _publicInputs, bytes calldata _teeSignature)
    internal
    view
  {
    bytes32 finalDigest =
      sha256(abi.encodePacked(OxideConstants.TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND, _publicInputs));
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertTeeActive(signer);
  }

  /// @inheritdoc ITippedPortal
  /// @dev Also runs the three refund routes: to the Pool they are the same shape as a withdrawal. Refunds report
  ///      the freeze epoch, since they all run post-freeze and verify against the freeze snapshot.
  function processWithdrawal(bytes calldata _processData)
    external
    override(ITippedPortal)
    returns (ITippedPortal.RewardContext memory portalContext)
  {
    require(msg.sender == POOL, Errors.OxidePortal__NotPool());
    bytes4 selector = Decoder.selectorOf(_processData);

    if (selector == IOxidePortal.withdraw.selector) {
      IOxidePortal.WithdrawArgs calldata args = Decoder.parseWithdraw(_processData);
      uint256 netAfterTips = _runWithdraw(args);
      return ITippedPortal.RewardContext({
        operationSelector: selector,
        epochNumber: args.epochNumber,
        messageLeafIndex: args.leafIndex,
        pathLength: args.path.length,
        tip: args.content.processorTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalWithdrawPolicyData({recipient: args.content.recipient, recipientAmount: netAfterTips})
        )
      });
    }

    if (selector == IOxidePortal.refundFrozenNotes.selector) {
      IOxidePortal.RefundFrozenNotesArgs calldata args = Decoder.parseRefundFrozenNotes(_processData);
      uint256 recipientAmount = _runRefundFrozenNotes(args);
      return ITippedPortal.RewardContext({
        operationSelector: selector,
        epochNumber: $freezeEpochNumber,
        // Zero: a frozen-notes refund proves against the freeze archive, not against an outbox message.
        messageLeafIndex: 0,
        pathLength: 0,
        tip: args.processorTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalRefundFrozenNotesPolicyData({
            recipient: args.recipient, recipientAmount: recipientAmount, frozenNoteCount: args.nullifiers.length
          })
        )
      });
    }

    if (selector == IOxidePortal.refundFrozenDeposit.selector) {
      IOxidePortal.RefundFrozenDepositArgs calldata args = Decoder.parseRefundFrozenDeposit(_processData);
      uint256 recipientAmount = _runRefundFrozenDeposit(args);
      return ITippedPortal.RewardContext({
        operationSelector: selector,
        epochNumber: $freezeEpochNumber,
        // Zero for the same reason as above.
        messageLeafIndex: 0,
        pathLength: 0,
        tip: args.processorTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalWithdrawPolicyData({recipient: args.recipient, recipientAmount: recipientAmount})
        )
      });
    }

    if (selector == IOxidePortal.refundUnprocessedDeposit.selector) {
      IOxidePortal.RefundUnprocessedDepositArgs calldata args = Decoder.parseRefundUnprocessedDeposit(_processData);
      uint256 recipientAmount = _runRefundUnprocessedDeposit(args);
      return ITippedPortal.RewardContext({
        operationSelector: selector,
        epochNumber: $freezeEpochNumber,
        messageLeafIndex: args.messageLeafIndex,
        pathLength: args.inboxSiblingPath.length,
        tip: args.processorTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalWithdrawPolicyData({recipient: args.recipient, recipientAmount: recipientAmount})
        )
      });
    }

    revert Errors.OxidePortal__UnsupportedOperation(selector);
  }

  /// @inheritdoc ITippedPortal
  function consumeProverClaimContext(bytes calldata _claimData, uint256 _epochNumber, uint256 _proofLength)
    external
    override(ITippedPortal)
    returns (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData)
  {
    require(msg.sender == POOL, Errors.OxidePortal__NotPool());
    operationSelector = Decoder.selectorOf(_claimData);

    if (operationSelector == IOxidePortal.withdraw.selector) {
      IOxidePortal.ProverClaimArgs calldata args = Decoder.parseProverClaimWithdraw(_claimData);
      (messageContent, tip, policyData) = _consumeWithdrawProverClaim(args, _epochNumber, _proofLength);
    } else {
      revert Errors.OxidePortal__UnsupportedOperation(operationSelector);
    }
  }

  /// @dev Validates a withdrawal-shaped prover claim and marks it spent. A claim consumes no outbox leaf, so the
  ///      freeze depth is capped against the proof length the Pool checks membership at.
  /// @param _epochNumber Epoch the claimed message was proven in.
  /// @param _proofLength Length of the outbox membership path the Pool uses.
  /// @return messageContent Content hash of the withdrawal message.
  /// @return tip Prover tip the withdrawal commits to.
  /// @return policyData ABI-encoded subsidy-policy input.
  function _consumeWithdrawProverClaim(
    IOxidePortal.ProverClaimArgs calldata _args,
    uint256 _epochNumber,
    uint256 _proofLength
  ) internal returns (bytes32 messageContent, uint256 tip, bytes memory policyData) {
    bytes32 messageHash = Hash.sha256ToField(_buildWithdrawalMessage(_args.content));
    _enforceFreezeGate(_args.checkpointNumber, _epochNumber, _proofLength);

    require(
      !$isWithdrawalProverClaimSpent[_args.withdrawalId],
      Errors.OxidePortal__WithdrawalProverClaimAlreadyMade(_args.withdrawalId)
    );
    $isWithdrawalProverClaimSpent[_args.withdrawalId] = true;

    bytes32 archiveRoot = ROLLUP.archiveAt(_args.checkpointNumber);
    require(archiveRoot != bytes32(0), Errors.OxidePortal__UnknownCheckpoint());
    // A proposed checkpoint can still be pruned, so the signed archive must be a proven one.
    require(_args.checkpointNumber <= ROLLUP.getProvenCheckpointNumber(), Errors.OxidePortal__UnprovenCheckpoint());
    _validateWithdrawalTeeSignature(archiveRoot, _args.withdrawalId, messageHash, _args.teeSignature);

    messageContent = _withdrawalContentHash(_args.content);
    tip = _args.content.proverTip;
    policyData = abi.encode(
      IOxidePortal.OxidePortalProverClaimPolicyData({
        recipient: _args.content.recipient,
        recipientAmount: _args.content.amount - _args.content.processorTip - _args.content.proverTip
      })
    );
  }

  /// @inheritdoc ITippedPortal
  function release(uint256 _amount, address _to) external override(ITippedPortal) {
    require(msg.sender == POOL, Errors.OxidePortal__NotPool());
    require(_to != address(0), Errors.OxidePortal__ZeroReleaseTarget());
    UNDERLYING.safeTransfer(_to, _amount);
    emit TipReleased(_to, _amount);
  }

  /// @dev The Pool's only route into the portal is `processWithdrawal`, so a direct call from it is rejected and
  ///      reward accounting stays on one path. Anyone else may finalise directly, but only untipped: a processor
  ///      tip is what the Pool pays out. A prover tip does not block a direct call, since provers claim it through
  ///      the Pool afterwards whoever finalised.
  function _enforceDirectCallRule(uint256 _processorTip) internal view {
    require(msg.sender != POOL, Errors.OxidePortal__PoolMustUseDispatch());
    require(_processorTip == 0, Errors.OxidePortal__DirectCallTipped());
  }

  /// @dev Per-transaction amount limit, applied to withdrawals and refunds.
  function _enforceTxCap(uint256 _amount) internal pure {
    require(_amount <= OxideConstants.TX_AMOUNT_CAP, Errors.Caps__TxLimitSurpassed());
  }

  /// @inheritdoc IOxidePortal
  /// @dev A non-zero `pcr0Hash` is the registered flag. Registration requires an approved measurement and the
  ///      allow-list is append-only, so a registered TEE stays active.
  function isTeeActive(address _tee) external view override(IOxidePortal) returns (bool) {
    return $teeBindings[_tee].pcr0Hash != bytes32(0);
  }

  /// @dev `isTeeActive` as a check, so a signature from an unknown key reverts with `UnregisteredTEE` rather than
  ///      something generic.
  function _assertTeeActive(address _tee) internal view {
    require($teeBindings[_tee].pcr0Hash != bytes32(0), Errors.OxidePortal__UnregisteredTEE());
  }

  /// @dev Rebuilds the L2->L1 message envelope the withdrawal was sent as.
  function _buildWithdrawalMessage(WithdrawContent memory _content)
    internal
    view
    returns (DataStructures.L2ToL1Msg memory)
  {
    return DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: $l2Portal, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
      content: _withdrawalContentHash(_content)
    });
  }

  /// @dev Content hash of a withdrawal, matching the `tippedWithdraw` call the L2 portal encoded.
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

  /// @dev Requires a registered TEE to have signed this withdrawal against this archive root.
  /// @param _archiveRoot Archive root at the anchor checkpoint.
  /// @param _withdrawalId The portal's replay key for the withdrawal.
  /// @param _messageHash Hash of the L2->L1 message.
  /// @param _teeSignature Signature over the domain-separated digest of the three.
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
    _assertTeeActive(signer);
  }
}
