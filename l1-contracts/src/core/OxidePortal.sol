// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {CheckpointLog, IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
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
 * @notice Portal that escrows the token and handles deposits and withdrawals to and from L2. On top of standard Noir
 * proofs requires also TEE signatures. See engineering-design-docs/oxide.md for more details.
 */
contract OxidePortal is Caps, Ownable, IOxidePortal {
  using SafeERC20 for IERC20;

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
  uint256 public immutable ROLLUP_VERSION;

  /// @notice Reward Pool authorised to submit tipped withdrawals and to drain accrued processor / prover tips.
  address public immutable POOL;

  mapping(address tee => TEERegistrationLib.TEEBinding binding) public $teeBindings;

  /// @notice Values are `keccak256(PCR0 bytes)` as exposed by NitroValidator.
  mapping(bytes32 pcr0Hash => bool approved) public $approvedTeePcr0;

  // TODO: align naming with l2 token from circuits.
  bytes32 public $l2Portal;

  bool public $initialized;

  /// @dev Independent of outbox leaf consumption; prevents replaying the same TEE-approved withdrawal through
  ///      another outbox leaf/path.
  mapping(bytes32 withdrawalId => bool spent) public $isWithdrawalSpent;

  mapping(bytes32 withdrawalId => bool spent) public $isWithdrawalProverClaimSpent;

  mapping(bytes32 nullifier => bool spent) public $isRefundNullifierSpent;

  bool public $frozen;
  uint256 public $freezeCheckpointNumber;
  uint256 public $freezeEpochNumber;
  bytes32 public $freezeArchive;

  /// @notice Membership proofs for messages from the freeze epoch are verified against this out hash, accumulated
  ///         up to the freeze checkpoint.
  bytes32 public $epochOutHashAtFreezeTime;

  event Initialized(bytes32 l2Portal);

  event Frozen(
    uint256 indexed checkpointNumber, uint256 indexed epochNumber, bytes32 archive, bytes32 epochOutHashAtFreezeTime
  );

  event Deposit(bytes32 indexed recipientHash, uint256 amount, bytes32 key, uint256 index);

  /// @notice `amount` is net — gross withdrawal minus `processorTip` and `proverTip`.
  event WithdrawFromAztec(address indexed recipient, uint256 amount);

  event TipReleased(address indexed to, uint256 amount);

  struct RefundVerifiers {
    IVerifier frozenNotes;
    IVerifier frozenDeposit;
    IVerifier unprocessedDeposit;
  }

  constructor(
    address _owner,
    address _pool,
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

  /// @notice Add a Nitro PCR0 measurement to the allow-list of images that may register TEEs
  ///         permissionlessly. The allow-list is append-only: once approved, a PCR0 remains
  ///         approved for the lifetime of the portal. To stop trusting a measurement after the
  ///         fact, the owner must `freeze` the portal and let users recover funds through the refund.
  function approveTeePcr0(bytes32 _pcr0Hash) external override(IOxidePortal) onlyOwner {
    TEERegistrationLib.approvePcr0($approvedTeePcr0, _pcr0Hash);
  }

  /**
   * @notice Stage Nitro CA certificate verification in a separate transaction.
   * @dev Call this for each intermediate CA in the attestation cabundle, in root-to-leaf order.
   *      The underlying `CertManager` caches verified cert metadata, keeping `registerTee` below
   *      the block gas limit. Pair with `verifyTeeClientCert` for the leaf so the eventual
   *      `registerTee` carries only the COSE-signature verify cost.
   */
  function verifyTeeCACert(bytes calldata _cert, bytes32 _parentCertHash)
    external
    override(IOxidePortal)
    returns (bytes32 certHash)
  {
    return TEERegistrationLib.verifyCACert(TEE_CERT_MANAGER, _cert, _parentCertHash);
  }

  /**
   * @notice Stage the per-attestation leaf (enclave) certificate in a separate transaction.
   * @dev Mirrors `verifyTeeCACert`, but caches the leaf cert verification so the in-`registerTee`
   *      `NitroValidator.verifyCertBundle` walk hits the cached short-circuit and skips one P-384
   *      ECDSA verify (~9M gas on Ethereum). Caller must have already staged every cabundle
   *      intermediate; `_parentCertHash` is `keccak256` of the last cabundle entry (the cert that
   *      issued the leaf).
   */
  function verifyTeeClientCert(bytes calldata _cert, bytes32 _parentCertHash)
    external
    override(IOxidePortal)
    returns (bytes32 certHash)
  {
    return TEERegistrationLib.verifyClientCert(TEE_CERT_MANAGER, _cert, _parentCertHash);
  }

  /**
   * @notice Stage 1 of the attestation pre-verify: SHA-384(attestationTbs).
   * @dev Under EIP-7883 (osaka), SHA-384 over a typical AWS Nitro TBS (~3-5KB) costs ~6-10M gas
   *      on its own; combined with a single P-384 ECDSA verify (~11.5M Jacobian), they exceed the
   *      ~16.78M per-tx limit. Splitting them into two staging txs keeps each one under the limit
   *      and lets `registerTee` short-circuit past both.
   */
  function verifyTeeAttestationHash(bytes calldata _attestationTbs)
    external
    override(IOxidePortal)
    returns (bytes32 attestationTbsKeccak)
  {
    return TEERegistrationLib.verifyAttestationHash(TEE_NITRO_VALIDATOR, _attestationTbs);
  }

  /**
   * @notice Stage 2 of the attestation pre-verify: ECDSA-P384 against the staged SHA-384.
   * @dev Requires `verifyTeeAttestationHash` to have run for this TBS (so the SHA-384 is cached)
   *      and `verifyTeeClientCert` to have staged the leaf cert. `_attestationTbsKeccak` is the
   *      return value of `verifyTeeAttestationHash`; `_leafCertHash` is the return value of
   *      `verifyTeeClientCert`.
   */
  function verifyTeeAttestationSig(bytes32 _attestationTbsKeccak, bytes calldata _signature, bytes32 _leafCertHash)
    external
    override(IOxidePortal)
  {
    TEERegistrationLib.verifyAttestationSig(TEE_NITRO_VALIDATOR, _attestationTbsKeccak, _signature, _leafCertHash);
  }

  /**
   * @notice Permissionlessly register a TEE whose Nitro attestation proves an approved PCR0.
   * @dev See `TEERegistrationLib.registerTee` for the full pipeline (PCR0 / user_data binding /
   *      on-curve check / address derivation / L2 mirror message). The portal owns the storage +
   *      immutables and delegates everything else to the lib.
   */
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

  /// @dev Builds the per-call `PortalContext` from the portal's storage + immutables. Split out
  ///      so `registerTee`'s stack frame stays slim enough for solc.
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

  /**
   * @notice Bind this portal to its L2 counterpart. One-shot, owner-only.
   */
  function initialize(bytes32 _l2Portal) external override(IOxidePortal) onlyOwner {
    require(!$initialized, Errors.OxidePortal__AlreadyInitialized());
    require(_l2Portal != bytes32(0), Errors.OxidePortal__ZeroL2Portal());
    $l2Portal = _l2Portal;
    $initialized = true;
    emit Initialized(_l2Portal);
  }

  function L2_PORTAL() external view override(ITippedPortal) returns (bytes32) {
    return $l2Portal;
  }

  /**
   * @notice Escrow underlying and enqueue an L1 -> L2 claim message.
   * @dev The claim content hash is `claim(bytes32,uint256)`. The recipient hash hides the
   *      L2 recipient until claim time; the amount remains public and must fit the L2 `u128`.
   */
  function deposit(bytes32 _recipientHash, uint256 _amount)
    external
    override(IOxidePortalDeposit)
    returns (bytes32 key, uint256 index)
  {
    require($initialized, Errors.OxidePortal__Uninitialized());
    require(!$frozen, Errors.OxidePortal__FrozenPortal());
    require(_recipientHash != bytes32(0), Errors.OxidePortal__ZeroRecipientHash());
    require(_amount > 0, Errors.OxidePortal__ZeroAmount());
    require(_amount <= type(uint128).max, Errors.OxidePortal__AmountTooLarge());
    _markUsage(_amount);

    // TODO(GK-759): Restore nullifier unlinkability.
    bytes32 contentHash = Hash.sha256ToField(abi.encodeWithSignature("claim(bytes32,uint256)", _recipientHash, _amount));

    UNDERLYING.safeTransferFrom(msg.sender, address(this), _amount);

    (key, index) = INBOX.sendL2Message(
      DataStructures.L2Actor({actor: $l2Portal, version: ROLLUP_VERSION}),
      contentHash,
      OxideConstants.PORTAL_CONSTANT_SECRET_HASH
    );

    emit Deposit(_recipientHash, _amount, key, index);
  }

  /**
   * @notice Consume an L2 -> L1 withdrawal message and release escrowed tokens.
   * @dev The TEE finalization digest binds an archive root containing the L2
   *      operation anchor. L1 derives that root from `_checkpointNumber`, so callers
   *      cannot choose an uncommitted root. The outbox path is intentionally excluded:
   *      `OUTBOX.consume` is the source of truth for membership and leaf consumption.
   */
  function withdraw(IOxidePortal.WithdrawArgs calldata _args) external override(IOxidePortal) {
    _enforceDirectCallRule(_args.content.processorTip);
    _runWithdraw(_args);
  }

  /// @dev Body shared by the public `withdraw` (direct path) and `processWithdrawal` (Pool path).
  ///      The direct-call rule is enforced at each external entrypoint, not here, so callers reach
  ///      this helper only after the rule has been checked or bypassed by the Pool.
  function _runWithdraw(IOxidePortal.WithdrawArgs calldata _args) internal returns (uint256 recipientAmount) {
    require($initialized, Errors.OxidePortal__Uninitialized());
    // Pre-freeze epochs stay claimable through the normal outbox even after freeze.
    require(!$frozen || _args.epochNumber < $freezeEpochNumber, Errors.OxidePortal__EpochNotBeforeFreeze());
    require(!$isWithdrawalSpent[_args.withdrawalId], Errors.OxidePortal__WithdrawalAlreadyClaimed());
    $isWithdrawalSpent[_args.withdrawalId] = true;
    _enforceTxCap(_args.content.amount);

    DataStructures.L2ToL1Msg memory message = _buildWithdrawalMessage(_args.content);

    bytes32 archiveRoot = ROLLUP.archiveAt(_args.checkpointNumber);
    require(archiveRoot != bytes32(0), Errors.OxidePortal__UnknownCheckpoint());
    // If not proven we should be failing at the OUTBOX anyway, but fails earlier and more explicit here.
    require(_args.checkpointNumber <= ROLLUP.getProvenCheckpointNumber(), Errors.OxidePortal__UnprovenCheckpoint());

    bytes32 messageHash = Hash.sha256ToField(message);
    _validateWithdrawalTeeSignature(archiveRoot, _args.withdrawalId, messageHash, _args.teeSignature);

    OUTBOX.consume(message, Epoch.wrap(_args.epochNumber), _args.numCheckpointsInEpoch, _args.leafIndex, _args.path);

    recipientAmount = _args.content.amount - _args.content.processorTip - _args.content.proverTip;
    UNDERLYING.safeTransfer(_args.content.recipient, recipientAmount);

    emit WithdrawFromAztec(_args.content.recipient, recipientAmount);
  }

  /**
   * @notice Freeze normal portal operation and snapshot the old rollup's proven outbox boundary.
   * @dev The owner may freeze explicitly. Otherwise the old rollup must already be non-canonical.
   */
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

    CheckpointLog memory checkpoint = ROLLUP.getCheckpoint(checkpointNumber);
    uint256 epochNumber = Epoch.unwrap(ROLLUP.getEpochForCheckpoint(checkpointNumber));

    $frozen = true;
    $freezeCheckpointNumber = checkpointNumber;
    $freezeEpochNumber = epochNumber;
    $freezeArchive = archiveRoot;
    $epochOutHashAtFreezeTime = checkpoint.outHash;

    emit Frozen(checkpointNumber, epochNumber, archiveRoot, checkpoint.outHash);
  }

  /**
   * @notice Refund notes that were not spend before rollup freeze.
   */
  function refundFrozenNotes(IOxidePortal.RefundFrozenNotesArgs calldata _args) external override(IOxidePortal) {
    _enforceDirectCallRule(_args.processorTip);
    _runRefundFrozenNotes(_args);
  }

  /// @dev Body shared by the public `refundFrozenNotes` (direct path) and `processWithdrawal` (Pool path).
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

    // Tip stays in escrow for the Pool to drain via `release`; recipient gets the net.
    recipientAmount = _args.amount - _args.processorTip;
    UNDERLYING.safeTransfer(_args.recipient, recipientAmount);

    emit WithdrawFromAztec(_args.recipient, recipientAmount);
  }

  /**
   * @notice Refund an L1 deposit whose L1->L2 message was never claimed on L2 before the portal froze.
   * @dev Public inputs are encoded for the Noir verifier as
   *      `[chain_id, rollup_version, l2_portal, archive, amount, recipient, siloed_nullifier]`.
   *      One deposit per proof (the circuit is bound to a single message). `_siloedNullifier` is the
   *      L2 nullifier `consume_l1_to_l2_message` would emit for this deposit; marking it spent in
   *      `$isRefundNullifierSpent` prevents the same frozen deposit from being refunded twice.
   */
  function refundFrozenDeposit(IOxidePortal.RefundFrozenDepositArgs calldata _args) external override(IOxidePortal) {
    _enforceDirectCallRule(_args.processorTip);
    _runRefundFrozenDeposit(_args);
  }

  /// @dev Body shared by the public `refundFrozenDeposit` (direct path) and `processWithdrawal` (Pool path).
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

  function refundUnprocessedDeposit(IOxidePortal.RefundUnprocessedDepositArgs calldata _args)
    external
    override(IOxidePortal)
  {
    _enforceDirectCallRule(_args.processorTip);
    _runRefundUnprocessedDeposit(_args);
  }

  /// @dev Body shared by the public `refundUnprocessedDeposit` (direct path) and `processWithdrawal` (Pool path).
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

    recipientAmount = _args.amount - _args.processorTip;
    UNDERLYING.safeTransfer(_args.recipient, recipientAmount);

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
    _assertTeeActive(signer);
  }

  /**
   * @notice Refund a freeze-epoch L2 -> L1 withdrawal after the rollup got frozen.
   */
  function refundWithdrawal(IOxidePortal.RefundWithdrawalArgs calldata _args) external override(IOxidePortal) {
    _enforceDirectCallRule(_args.content.processorTip);
    _runRefundWithdrawal(_args);
  }

  /// @dev Body shared by the public `refundWithdrawal` (direct path) and `processWithdrawal` (Pool path).
  function _runRefundWithdrawal(IOxidePortal.RefundWithdrawalArgs calldata _args)
    internal
    returns (uint256 recipientAmount)
  {
    require($initialized, Errors.OxidePortal__Uninitialized());
    require($frozen, Errors.OxidePortal__NotFrozen());
    require(_args.epochNumber == $freezeEpochNumber, Errors.OxidePortal__NotFreezeEpoch());
    require(!$isWithdrawalSpent[_args.withdrawalId], Errors.OxidePortal__WithdrawalAlreadyClaimed());
    $isWithdrawalSpent[_args.withdrawalId] = true;
    _enforceTxCap(_args.content.amount);

    DataStructures.L2ToL1Msg memory message = _buildWithdrawalMessage(_args.content);
    bytes32 messageHash = Hash.sha256ToField(message);

    _validateWithdrawalTeeSignature($freezeArchive, _args.withdrawalId, messageHash, _args.teeSignature);

    // Prove membership against the out hash pinned at freeze, so post-freeze messages cannot be
    // refunded (`numCheckpointsInEpoch` is caller-supplied). TODO: pin the freeze checkpoint count
    // instead and consume at that depth — then this check, `$epochOutHashAtFreezeTime`, and
    // `frozenPath` can all be dropped.
    require(_args.frozenPath.length == _args.currentPath.length, Errors.OxidePortal__FrozenPathLengthMismatch());
    MerkleLib.verifyMembership(_args.frozenPath, messageHash, _args.leafIndex, $epochOutHashAtFreezeTime);

    OUTBOX.consume(
      message, Epoch.wrap(_args.epochNumber), _args.numCheckpointsInEpoch, _args.leafIndex, _args.currentPath
    );

    recipientAmount = _args.content.amount - _args.content.processorTip - _args.content.proverTip;
    UNDERLYING.safeTransfer(_args.content.recipient, recipientAmount);

    emit WithdrawFromAztec(_args.content.recipient, recipientAmount);
  }

  /// @notice Pool-only entrypoint for finalizing a tipped withdrawal-shaped operation.
  function processWithdrawal(bytes calldata _processData)
    external
    override(ITippedPortal)
    returns (ITippedPortal.RewardContext memory portalContext)
  {
    require(msg.sender == POOL, Errors.OxidePortal__NotPool());
    bytes4 selector = Decoder.selectorOf(_processData);

    if (selector == IOxidePortal.withdraw.selector) {
      IOxidePortal.WithdrawArgs calldata args = Decoder.parseWithdraw(_processData);
      uint256 recipientAmount = _runWithdraw(args);
      return ITippedPortal.RewardContext({
        operationSelector: selector,
        epochNumber: args.epochNumber,
        checkpointNumber: args.checkpointNumber,
        messageLeafIndex: args.leafIndex,
        pathLength: args.path.length,
        tip: args.content.processorTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalWithdrawPolicyData({
            recipient: args.content.recipient, recipientAmount: recipientAmount
          })
        )
      });
    }

    if (selector == IOxidePortal.refundWithdrawal.selector) {
      IOxidePortal.RefundWithdrawalArgs calldata args = Decoder.parseRefundWithdrawal(_processData);
      uint256 recipientAmount = _runRefundWithdrawal(args);
      // The refund path is anchored to the freeze snapshot, so the proven checkpoint the Pool
      // attributes the processor reward to is the freeze checkpoint.
      return ITippedPortal.RewardContext({
        operationSelector: selector,
        epochNumber: args.epochNumber,
        checkpointNumber: $freezeCheckpointNumber,
        messageLeafIndex: args.leafIndex,
        pathLength: args.currentPath.length,
        tip: args.content.processorTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalWithdrawPolicyData({
            recipient: args.content.recipient, recipientAmount: recipientAmount
          })
        )
      });
    }

    // The noir-proof refund paths share the same shape from the Pool's perspective: they all run
    // post-freeze and verify against the freeze snapshot, so they all report the freeze epoch /
    // checkpoint.

    if (selector == IOxidePortal.refundFrozenNotes.selector) {
      IOxidePortal.RefundFrozenNotesArgs calldata args = Decoder.parseRefundFrozenNotes(_processData);
      uint256 recipientAmount = _runRefundFrozenNotes(args);
      return ITippedPortal.RewardContext({
        operationSelector: selector,
        epochNumber: $freezeEpochNumber,
        checkpointNumber: $freezeCheckpointNumber,
        // Both are zero as membership check is not required for frozen notes refunds.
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
        checkpointNumber: $freezeCheckpointNumber,
        // Both are zero as membership check is not required for frozen deposit refunds.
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
        checkpointNumber: $freezeCheckpointNumber,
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

  /// @notice Validate Portal-specific prover-claim data and return the message content plus the
  ///         Portal-authoritative reward fields.
  function consumeProverClaimContext(bytes calldata _claimData)
    external
    override(ITippedPortal)
    returns (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData)
  {
    require(msg.sender == POOL, Errors.OxidePortal__NotPool());
    operationSelector = Decoder.selectorOf(_claimData);

    if (operationSelector == IOxidePortal.withdraw.selector) {
      IOxidePortal.ProverClaimArgs calldata args = Decoder.parseProverClaimWithdraw(_claimData);
      (messageContent, tip, policyData) = _consumeWithdrawProverClaim(args);
    } else if (operationSelector == IOxidePortal.refundWithdrawal.selector) {
      IOxidePortal.ProverClaimRefundWithdrawalArgs calldata args = Decoder.parseProverClaimRefundWithdrawal(_claimData);
      (messageContent, tip, policyData) = _consumeRefundWithdrawalProverClaim(args);
    } else {
      revert Errors.OxidePortal__UnsupportedOperation(operationSelector);
    }
  }

  function _consumeWithdrawProverClaim(IOxidePortal.ProverClaimArgs calldata _args)
    internal
    returns (bytes32 messageContent, uint256 tip, bytes memory policyData)
  {
    // The withdraw branch covers messages whose TEE signature is over the per-checkpoint archive.
    // After freeze, freeze-epoch messages have to go through `refundWithdrawal` so the snapshot
    // membership check can run, hence strict `<`.
    require(!$frozen || _args.epochNumber < $freezeEpochNumber, Errors.OxidePortal__EpochNotBeforeFreeze());

    require(
      !$isWithdrawalProverClaimSpent[_args.withdrawalId],
      Errors.OxidePortal__WithdrawalProverClaimAlreadyMade(_args.withdrawalId)
    );
    $isWithdrawalProverClaimSpent[_args.withdrawalId] = true;

    bytes32 archiveRoot = ROLLUP.archiveAt(_args.checkpointNumber);
    require(archiveRoot != bytes32(0), Errors.OxidePortal__UnknownCheckpoint());
    bytes32 messageHash = Hash.sha256ToField(_buildWithdrawalMessage(_args.content));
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

  function _consumeRefundWithdrawalProverClaim(IOxidePortal.ProverClaimRefundWithdrawalArgs calldata _args)
    internal
    returns (bytes32 messageContent, uint256 tip, bytes memory policyData)
  {
    require($frozen, Errors.OxidePortal__NotFrozen());
    // For epoch < freeze epoch, the check in _consumeWithdrawProverClaim path is sufficient.
    require(_args.epochNumber == $freezeEpochNumber, Errors.OxidePortal__NotFreezeEpoch());

    require(
      !$isWithdrawalProverClaimSpent[_args.withdrawalId],
      Errors.OxidePortal__WithdrawalProverClaimAlreadyMade(_args.withdrawalId)
    );
    $isWithdrawalProverClaimSpent[_args.withdrawalId] = true;

    bytes32 messageHash = Hash.sha256ToField(_buildWithdrawalMessage(_args.content));
    _validateWithdrawalTeeSignature($freezeArchive, _args.withdrawalId, messageHash, _args.teeSignature);

    // Prove that the message sits under the out-hash captured at freeze time.
    MerkleLib.verifyMembership(_args.frozenPath, messageHash, _args.leafIndex, $epochOutHashAtFreezeTime);

    messageContent = _withdrawalContentHash(_args.content);
    tip = _args.content.proverTip;
    policyData = abi.encode(
      IOxidePortal.OxidePortalProverClaimPolicyData({
        recipient: _args.content.recipient,
        recipientAmount: _args.content.amount - _args.content.processorTip - _args.content.proverTip
      })
    );
  }

  /// @notice Release `_amount` of escrowed underlying to `_to`. Restricted to the Pool — the only
  ///         address allowed to drain accrued processor/prover tips. The Portal does no further
  ///         accounting here; the Pool is responsible for tracking what each processor/prover is
  ///         owed and calling `release` for the right amount.
  function release(uint256 _amount, address _to) external override(ITippedPortal) {
    require(msg.sender == POOL, Errors.OxidePortal__NotPool());
    require(_to != address(0), Errors.OxidePortal__ZeroReleaseTarget());
    UNDERLYING.safeTransfer(_to, _amount);
    emit TipReleased(_to, _amount);
  }

  /// @dev Gate the direct calls. The Pool's only Portal route is `processWithdrawal`, so a direct
  ///      call from `POOL` is rejected outright — that keeps processor reward accounting and
  ///      subsidies on a single code path. Non-Pool callers may still finalize directly, but
  ///      only with `processorTip == 0`; prover tips remain claimable by eligible provers through
  ///      the Pool regardless of who finalized, so a non-zero prover tip does not block a direct
  ///      call.
  function _enforceDirectCallRule(uint256 _processorTip) internal view {
    require(msg.sender != POOL, Errors.OxidePortal__PoolMustUseDispatch());
    require(_processorTip == 0, Errors.OxidePortal__DirectCallTipped());
  }

  function _enforceTxCap(uint256 _amount) internal pure {
    require(_amount <= OxideConstants.TX_AMOUNT_CAP, Errors.Caps__TxLimitSurpassed());
  }

  /// @dev A TEE counts as active if it has been registered (`pcr0Hash != 0`). Registration
  ///      requires an approved PCR0, and the allow-list is append-only, so a non-zero binding
  ///      implies an approved measurement.
  function isTeeActive(address _tee) external view override(IOxidePortal) returns (bool) {
    return $teeBindings[_tee].pcr0Hash != bytes32(0);
  }

  /// @dev Like `isTeeActive`, but reverts with `UnregisteredTEE` for an unknown signer. Use at
  ///      TEE-signature gates so callers get an explicit "you signed with the wrong key" error
  ///      instead of a generic revert.
  function _assertTeeActive(address _tee) internal view {
    require($teeBindings[_tee].pcr0Hash != bytes32(0), Errors.OxidePortal__UnregisteredTEE());
  }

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
    _assertTeeActive(signer);
  }
}
