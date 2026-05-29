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
import {ITEEPortal} from "./interfaces/ITEEPortal.sol";
import {IPredicate} from "./IPredicate.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {INitroValidator, TEERegistrationLib} from "./lib/TEERegistrationLib.sol";

/**
 * @title TEEPortal
 * @notice L1 escrow for the Oxide bridge.
 * @dev The L1 content hashes and finalization digest are protocol interfaces:
 *      keep them byte-for-byte aligned with Noir and the TS TEE signer.
 */
contract TEEPortal is Caps, Ownable, ITEEPortal {
  using SafeERC20 for IERC20;

  /**
   * @notice Secret hash shared by Oxide L1 -> L2 messages.
   * @dev The L2 side consumes these messages with the zero secret preimage. Changing this
   *      breaks both deposits and signer-registration messages.
   *      Mirrored in `yarn-project/tee/src/constants.ts` as `BRIDGE_CONSTANT_SECRET_HASH`
   *      (and `BRIDGE_CONSTANT_SECRET = Fr.ZERO`). The jest test in
   *      `yarn-project/tee/src/constants.test.ts` asserts computeSecretHash(secret) equals the
   *      hardcoded hash; keep this value in sync with that file when changing.
   */
  bytes32 public constant CONSTANT_SECRET_HASH =
    bytes32(0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250);

  /// @notice Domain byte for final L1 withdrawal attestations; must match `oxide/digest.ts`.
  uint8 public constant TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED = 2;

  /// @notice Domain byte for frozen-notes-refund attestations; must match `oxide/digest.ts`.
  uint8 public constant TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND = 3;

  /// @notice Domain byte for frozen-deposit-refund attestations; must match `oxide/digest.ts`.
  uint8 public constant TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND = 4;

  /// @notice Domain byte for unprocessed-deposit-refund attestations; must match `oxide/digest.ts`.
  uint8 public constant TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND = 5;

  /// @notice Number of source nullifier slots exposed by the frozen-notes-refund Noir circuit.
  uint256 public constant FROZEN_NOTES_REFUND_NULLIFIER_COUNT = 10;

  /// @notice Number of public inputs passed to the frozen-notes-refund Noir verifier.
  /// @dev Layout: [chain_id, rollup_version, l2_contract_address, frozen_archive_root, amount, recipient,
  ///       n_0..n_{NULLIFIER_COUNT-1}].
  uint256 public constant FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT = FROZEN_NOTES_REFUND_NULLIFIER_COUNT + 6;

  /// @notice Number of public inputs passed to the frozen-deposit Noir verifier.
  /// @dev Layout: [chain_id, rollup_version, l2_contract_address, frozen_archive_root, amount, recipient,
  ///       siloed_nullifier]. One deposit per proof.
  uint256 public constant FROZEN_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT = 7;

  /// @notice Number of public inputs passed to the unprocessed-deposit Noir verifier.
  uint256 public constant UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT = 9;

  /// @notice Maximum accepted age for a Nitro attestation document.
  uint256 public constant TEE_ATTESTATION_MAX_AGE = 1 hours;

  /// @notice Authorisation predicate gating deposits.
  IPredicate public immutable PREDICATE;

  /**
   * @notice ERC20 escrowed by this portal.
   * @dev Fee-on-transfer and rebasing tokens are unsupported: the bridge message commits to
   *      `_amount`, so the escrowed balance must move by exactly that amount.
   */
  IERC20 public immutable UNDERLYING;

  /// @notice Aztec inbox used to enqueue L1 -> L2 claim messages.
  IInbox public immutable INBOX;

  /// @notice Aztec outbox used to verify L2 -> L1 withdrawal messages.
  IOutbox public immutable OUTBOX;

  /// @notice Aztec rollup used to authenticate archive roots.
  IRollup public immutable ROLLUP;

  /// @notice Registry used to check whether `ROLLUP` is still canonical.
  IRegistry public immutable REGISTRY;

  /// @notice Noir verifier for frozen archive note refunds.
  IVerifier public immutable FROZEN_NOTES_REFUND_VERIFIER;

  /// @notice Noir verifier for frozen-deposit refunds on a frozen archive.
  IVerifier public immutable FROZEN_DEPOSIT_REFUND_VERIFIER;

  /// @notice Noir verifier for unprocessed-deposit refunds (deposit posted to L1 inbox but never
  ///         absorbed into a proven L2 block before freeze).
  IVerifier public immutable UNPROCESSED_DEPOSIT_REFUND_VERIFIER;

  /// @notice Nitro certificate manager used to stage expensive CA certificate verification.
  ICertManager public immutable TEE_CERT_MANAGER;

  /// @notice Nitro attestation validator used for final permissionless TEE registration.
  INitroValidator public immutable TEE_NITRO_VALIDATOR;

  /// @notice Aztec rollup version this portal is paired with.
  uint256 public immutable ROLLUP_VERSION;

  /// @notice Registry of trusted TEE signers, keyed by their L1 Secp256k1 address.
  mapping(address tee => TEERegistrationLib.TEEBinding binding) public $teeBindings;

  /// @notice Approved Nitro PCR0 hashes. Values are `keccak256(PCR0 bytes)` as exposed by NitroValidator.
  mapping(bytes32 pcr0Hash => bool approved) public $approvedTeePcr0;

  // TODO: align naming with l2 token from circuits.
  /// @notice Address of the paired L2 `OxideBridge` contract.
  bytes32 public $l2Bridge;

  /// @notice Whether `initialize` has been called.
  bool public $initialized;

  /// @notice Tracks withdrawal ids already finalized on L1.
  /// @dev Independent of outbox leaf consumption; prevents replaying the same TEE-approved
  ///      withdrawal through another outbox leaf/path.
  mapping(bytes32 withdrawalId => bool spent) public $isWithdrawalSpent;

  /// @notice Nullifiers already spent through a refund (frozen-notes, frozen-deposit, or unprocessed-deposit).
  mapping(bytes32 nullifier => bool spent) public $isRefundNullifierSpent;

  /// @notice Whether the portal has been frozen for old-rollup recovery.
  bool public $frozen;

  /// @notice Proven checkpoint captured when the portal was frozen.
  uint256 public $freezeCheckpointNumber;

  /// @notice Epoch containing the frozen proven checkpoint.
  uint256 public $freezeEpochNumber;

  /// @notice Proven archive captured when the portal was frozen.
  bytes32 public $freezeArchive;

  /// @notice Epoch out hash accumulated up to the freeze checkpoint. Membership proofs for messages
  ///         from the freeze epoch are verified against this value.
  bytes32 public $epochOutHashAtFreezeTime;

  /// @notice Emitted once when the portal is bound to its L2 counterpart.
  event Initialized(bytes32 l2Bridge);

  /// @notice Emitted when the portal freezes normal operation for old-rollup recovery.
  event Frozen(
    uint256 indexed checkpointNumber, uint256 indexed epochNumber, bytes32 archive, bytes32 epochOutHashAtFreezeTime
  );

  /// @notice Emitted when a deposit enqueues an L1 -> L2 claim message.
  event Deposit(bytes32 indexed recipientHash, uint256 amount, bytes32 key, uint256 index);

  /// @notice Emitted when escrowed tokens are released on L1.
  event WithdrawFromAztec(address indexed recipient, uint256 amount);

  /// @notice Raised if `initialize` is called more than once.
  error AlreadyInitialized();
  /// @notice Raised if deposit or withdrawal is attempted before `initialize`.
  error Uninitialized();
  /// @notice Raised if `initialize` is passed the zero address for the L2 bridge.
  error ZeroL2Bridge();
  /// @notice Raised when the deposit predicate rejects the caller.
  error PredicateFailed();
  /// @notice Raised when a withdrawal digest has already been consumed.
  error WithdrawalAlreadyClaimed();
  /// @notice Raised when the TEE signature recovers a signer that was never registered via
  ///         `registerTee` (no binding exists for the recovered address).
  error UnregisteredTEE();
  /// @notice Raised when a deposit amount exceeds `type(uint128).max`, which is the
  /// largest value the L2 `claim` path (taking `u128`) can accept.
  error AmountTooLarge();
  /// @notice Raised when the rollup has no archive for the requested checkpoint.
  error UnknownCheckpoint();
  /// @notice Raised when the withdrawal anchor is not proven yet.
  error UnprovenCheckpoint();
  /// @notice Raised when normal operation is attempted after the portal has frozen.
  error FrozenPortal();
  /// @notice Raised when recovery operation is attempted before the portal has frozen.
  error NotFrozen();
  /// @notice Raised when trying to freeze an already frozen portal.
  error AlreadyFrozen();
  /// @notice Raised when a non-owner tries to freeze while the rollup is still canonical.
  error RollupStillCanonical();
  /// @notice Raised when a frozen withdrawal targets an epoch after the freeze epoch.
  error EpochAfterFreeze();
  /// @notice Raised when frozen and current outbox paths do not identify the same occurrence.
  error FrozenPathLengthMismatch();
  /// @notice Raised when a frozen-notes refund does not publish any note nullifier.
  error EmptyFrozenNotesRefundNullifiers();
  /// @notice Raised when a frozen-notes refund publishes more nullifiers than the Noir circuit accepts.
  error TooManyFrozenNotesRefundNullifiers(uint256 count);
  /// @notice Raised when a refund (frozen-notes or frozen-deposit) includes the zero padding value as an active
  /// nullifier.
  error ZeroRefundNullifier();
  /// @notice Raised when a refund (frozen-notes or frozen-deposit) tries to reuse an already spent nullifier.
  error RefundNullifierAlreadySpent(bytes32 nullifier);
  /// @notice Raised when the Noir frozen-notes verifier rejects the proof.
  error InvalidFrozenNotesRefundProof();

  /// @notice Raised when the Noir frozen-deposit verifier rejects the proof.
  error InvalidFrozenDepositRefundProof();

  /// @notice Raised when the Noir unprocessed-deposit verifier rejects the proof.
  error InvalidUnprocessedDepositRefundProof();

  /// @notice Aztec-side wiring passed to the constructor as a struct so the constructor stays
  ///         under solc's stack-depth limit.
  struct AztecWiring {
    IInbox inbox;
    IOutbox outbox;
    IRollup rollup;
    IRegistry registry;
    IVerifier frozenNotesRefundVerifier;
    IVerifier frozenDepositRefundVerifier;
    IVerifier unprocessedDepositRefundVerifier;
    uint256 rollupVersion;
  }

  constructor(
    address _owner,
    ICertManager _certManager,
    INitroValidator _nitroValidator,
    IPredicate _predicate,
    IERC20 _underlying,
    AztecWiring memory _aztec,
    uint256 _rate,
    uint256 _globalLimit,
    uint256 _txLimit
  ) Caps(_rate, _globalLimit, _txLimit) Ownable(_owner) {
    TEE_CERT_MANAGER = _certManager;
    TEE_NITRO_VALIDATOR = _nitroValidator;
    PREDICATE = _predicate;
    UNDERLYING = _underlying;
    INBOX = _aztec.inbox;
    OUTBOX = _aztec.outbox;
    ROLLUP = _aztec.rollup;
    REGISTRY = _aztec.registry;
    FROZEN_NOTES_REFUND_VERIFIER = _aztec.frozenNotesRefundVerifier;
    FROZEN_DEPOSIT_REFUND_VERIFIER = _aztec.frozenDepositRefundVerifier;
    UNPROCESSED_DEPOSIT_REFUND_VERIFIER = _aztec.unprocessedDepositRefundVerifier;
    ROLLUP_VERSION = _aztec.rollupVersion;
  }

  /// @notice Add a Nitro PCR0 measurement to the allow-list of images that may register TEEs
  ///         permissionlessly. The allow-list is append-only: once approved, a PCR0 remains
  ///         approved for the lifetime of the portal. To stop trusting a measurement after the
  ///         fact, the owner must `freeze` the portal and let users recover funds through the refund.
  function approveTeePcr0(bytes32 _pcr0Hash) external override(ITEEPortal) onlyOwner {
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
    override(ITEEPortal)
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
    override(ITEEPortal)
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
    override(ITEEPortal)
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
    override(ITEEPortal)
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
  ) external override(ITEEPortal) returns (bytes32 key, uint256 index) {
    require($initialized, Uninitialized());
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
      l2Bridge: $l2Bridge,
      rollupVersion: ROLLUP_VERSION,
      constantSecretHash: CONSTANT_SECRET_HASH,
      maxAttestationAge: TEE_ATTESTATION_MAX_AGE
    });
  }

  /**
   * @notice Bind this portal to its L2 counterpart. One-shot, owner-only.
   */
  function initialize(bytes32 _l2Bridge) external override(ITEEPortal) onlyOwner {
    require(!$initialized, AlreadyInitialized());
    require(_l2Bridge != bytes32(0), ZeroL2Bridge());
    $l2Bridge = _l2Bridge;
    $initialized = true;
    emit Initialized(_l2Bridge);
  }

  /**
   * @notice Escrow underlying and enqueue an L1 -> L2 claim message.
   * @dev The claim content hash is `claim(bytes32,uint256)`. The recipient hash hides the
   *      L2 recipient until claim time; the amount remains public and must fit the L2 `u128`.
   */
  function deposit(bytes32 _recipientHash, uint256 _amount, bytes calldata _predicateAuth)
    external
    override(ITEEPortal)
    returns (bytes32 key, uint256 index)
  {
    require($initialized, Uninitialized());
    require(!$frozen, FrozenPortal());
    require(_amount <= type(uint128).max, AmountTooLarge());
    require(PREDICATE.verify(msg.sender, _predicateAuth), PredicateFailed());
    _markUsage(_amount);

    bytes32 contentHash = Hash.sha256ToField(abi.encodeWithSignature("claim(bytes32,uint256)", _recipientHash, _amount));

    UNDERLYING.safeTransferFrom(msg.sender, address(this), _amount);

    (key, index) = INBOX.sendL2Message(
      DataStructures.L2Actor({actor: $l2Bridge, version: ROLLUP_VERSION}), contentHash, CONSTANT_SECRET_HASH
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
  function withdraw(
    WithdrawContent calldata _content,
    uint256 _epochNumber,
    uint256 _leafIndex,
    bytes32[] calldata _path,
    uint256 _checkpointNumber,
    bytes32 _withdrawalId,
    bytes calldata _teeSignature
  ) external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require(!$frozen, FrozenPortal());
    require(!$isWithdrawalSpent[_withdrawalId], WithdrawalAlreadyClaimed());
    $isWithdrawalSpent[_withdrawalId] = true;

    DataStructures.L2ToL1Msg memory message = _buildWithdrawalMessage(_content);

    bytes32 archiveRoot = ROLLUP.archiveAt(_checkpointNumber);
    require(archiveRoot != bytes32(0), UnknownCheckpoint());
    // If not proven we should be failing at the OUTBOX anyway, but fails earlier and more explicit here.
    require(_checkpointNumber <= ROLLUP.getProvenCheckpointNumber(), UnprovenCheckpoint());

    bytes32 messageHash = Hash.sha256ToField(message);
    _validateWithdrawalTeeSignature(archiveRoot, _withdrawalId, messageHash, _teeSignature);

    OUTBOX.consume(message, Epoch.wrap(_epochNumber), _leafIndex, _path);

    UNDERLYING.safeTransfer(_content.recipient, _content.amount);

    emit WithdrawFromAztec(_content.recipient, _content.amount);
  }

  /**
   * @notice Freeze normal portal operation and snapshot the old rollup's proven outbox boundary.
   * @dev The owner may freeze explicitly. Otherwise the old rollup must already be non-canonical.
   */
  function freeze() external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require(!$frozen, AlreadyFrozen());

    if (msg.sender != owner()) {
      IHaveVersion canonicalRollup = REGISTRY.getCanonicalRollup();
      require(address(canonicalRollup) != address(ROLLUP), RollupStillCanonical());
    }

    uint256 checkpointNumber = ROLLUP.getProvenCheckpointNumber();
    bytes32 archiveRoot = ROLLUP.archiveAt(checkpointNumber);
    require(archiveRoot != bytes32(0), UnknownCheckpoint());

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
   * @notice Refund directly from notes proven against the frozen archive.
   * @dev Public inputs are encoded for the Noir verifier as
   *      `[chain_id, rollup_version, l2_bridge, archive, amount, recipient, nullifier_0, ..., nullifier_n]`.
   */
  function refundFrozenNotes(
    address _recipient,
    uint256 _amount,
    bytes32[] calldata _nullifiers,
    bytes calldata _proof,
    bytes calldata _teeSignature
  ) external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require($frozen, NotFrozen());
    require(_nullifiers.length > 0, EmptyFrozenNotesRefundNullifiers());
    require(
      _nullifiers.length <= FROZEN_NOTES_REFUND_NULLIFIER_COUNT, TooManyFrozenNotesRefundNullifiers(_nullifiers.length)
    );

    bytes32[] memory publicInputs = new bytes32[](FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(ROLLUP_VERSION);
    publicInputs[2] = $l2Bridge;
    publicInputs[3] = $freezeArchive;
    publicInputs[4] = bytes32(_amount);
    publicInputs[5] = bytes32(uint256(uint160(_recipient)));

    for (uint256 i = 0; i < _nullifiers.length; i++) {
      bytes32 nullifier = _nullifiers[i];
      require(nullifier != bytes32(0), ZeroRefundNullifier());
      publicInputs[i + 6] = nullifier;
      require(!$isRefundNullifierSpent[nullifier], RefundNullifierAlreadySpent(nullifier));
      $isRefundNullifierSpent[nullifier] = true;
    }

    bytes32 finalDigest = sha256(abi.encodePacked(TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND, publicInputs));
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertTeeActive(signer);

    require(FROZEN_NOTES_REFUND_VERIFIER.verify(_proof, publicInputs), InvalidFrozenNotesRefundProof());

    UNDERLYING.safeTransfer(_recipient, _amount);

    emit WithdrawFromAztec(_recipient, _amount);
  }

  /**
   * @notice Refund an L1 deposit whose L1->L2 message was never claimed on L2 before the portal froze.
   * @dev Public inputs are encoded for the Noir verifier as
   *      `[chain_id, rollup_version, l2_bridge, archive, amount, recipient, siloed_nullifier]`.
   *      One deposit per proof (the circuit is bound to a single message). `_siloedNullifier` is the
   *      L2 nullifier `consume_l1_to_l2_message` would emit for this deposit; marking it spent in
   *      `$isRefundNullifierSpent` prevents the same frozen deposit from being refunded twice.
   */
  function refundFrozenDeposit(
    address _recipient,
    uint256 _amount,
    bytes32 _siloedNullifier,
    bytes calldata _proof,
    bytes calldata _teeSignature
  ) external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require($frozen, NotFrozen());
    require(_siloedNullifier != bytes32(0), ZeroRefundNullifier());
    require(!$isRefundNullifierSpent[_siloedNullifier], RefundNullifierAlreadySpent(_siloedNullifier));
    $isRefundNullifierSpent[_siloedNullifier] = true;

    bytes32[] memory publicInputs = new bytes32[](FROZEN_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(ROLLUP_VERSION);
    publicInputs[2] = bytes32(uint256(uint160(address(this))));
    publicInputs[3] = $freezeArchive;
    publicInputs[4] = bytes32(_amount);
    publicInputs[5] = bytes32(uint256(uint160(_recipient)));
    publicInputs[6] = _siloedNullifier;

    bytes32 finalDigest = sha256(abi.encodePacked(TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND, publicInputs));
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertTeeActive(signer);

    require(FROZEN_DEPOSIT_REFUND_VERIFIER.verify(_proof, publicInputs), InvalidFrozenDepositRefundProof());

    UNDERLYING.safeTransfer(_recipient, _amount);

    emit WithdrawFromAztec(_recipient, _amount);
  }

  function refundUnprocessedDeposit(
    address _recipient,
    uint256 _amount,
    bytes32 _siloedNullifier,
    bytes32 _messageHash,
    uint256 _messageLeafIndex,
    bytes32[] calldata _inboxSiblingPath,
    bytes calldata _proof,
    bytes calldata _teeSignature
  ) external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require($frozen, NotFrozen());
    require(_siloedNullifier != bytes32(0), ZeroRefundNullifier());
    require(!$isRefundNullifierSpent[_siloedNullifier], RefundNullifierAlreadySpent(_siloedNullifier));

    // Verify the message landed in the Inbox.
    _verifyInboxMembership(_messageHash, _messageLeafIndex, _inboxSiblingPath);

    // In the circuit we verify:
    // 1. the message was not processed before the rollup got frozen,
    // 2. the owner of the funds initiated the withdrawal (by verifying a signature,
    // 3. the in-circuit computed nullifier matches the input value.
    bytes32[] memory publicInputs =
      _unprocessedDepositRefundPublicInputs(_recipient, _amount, _messageHash, _messageLeafIndex, _siloedNullifier);
    require(UNPROCESSED_DEPOSIT_REFUND_VERIFIER.verify(_proof, publicInputs), InvalidUnprocessedDepositRefundProof());

    _validateUnprocessedDepositRefundTeeSignature(publicInputs, _teeSignature);

    // All the checks passed so we add the message nullifier to the nullifier set and transfer the funds.
    $isRefundNullifierSpent[_siloedNullifier] = true;

    UNDERLYING.safeTransfer(_recipient, _amount);

    emit WithdrawFromAztec(_recipient, _amount);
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

  /// @dev Build the public-input vector the unprocessed-deposit Noir verifier consumes and the TEE signs over.
  function _unprocessedDepositRefundPublicInputs(
    address _recipient,
    uint256 _amount,
    bytes32 _messageHash,
    uint256 _messageLeafIndex,
    bytes32 _siloedNullifier
  ) internal view returns (bytes32[] memory) {
    bytes32[] memory publicInputs = new bytes32[](UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(ROLLUP_VERSION);
    publicInputs[2] = bytes32(uint256(uint160(address(this))));
    publicInputs[3] = $freezeArchive;
    publicInputs[4] = bytes32(_amount);
    publicInputs[5] = bytes32(uint256(uint160(_recipient)));
    publicInputs[6] = _messageHash;
    publicInputs[7] = bytes32(_messageLeafIndex);
    publicInputs[8] = _siloedNullifier;
    return publicInputs;
  }

  function _validateUnprocessedDepositRefundTeeSignature(bytes32[] memory _publicInputs, bytes calldata _teeSignature)
    internal
    view
  {
    bytes32 finalDigest = sha256(abi.encodePacked(TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND, _publicInputs));
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertTeeActive(signer);
  }

  /**
   * @notice Refund a proven pre-freeze L2 -> L1 withdrawal after the rollup got frozen.
   * @dev For messages from the freeze epoch, `_frozenPath` proves membership against the epoch out hash pinned at
   *      freeze time; for messages from earlier epochs the outbox still holds the proven out hash and `OUTBOX.consume`
   *      does the membership check via `_currentPath`.
   */
  function refundWithdrawal(
    WithdrawContent calldata _content,
    uint256 _epochNumber,
    uint256 _leafIndex,
    bytes32[] calldata _frozenPath,
    bytes32[] calldata _currentPath,
    bytes32 _withdrawalId,
    bytes calldata _teeSignature
  ) external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require($frozen, NotFrozen());
    // Withdrawal messages emitted after the frozen epoch are not refundable via this path - from the POV of this
    // portal no withdrawal happened as the state from that epoch is discarded. Users can withdraw via the frozen notes
    // refund path.
    require(_epochNumber <= $freezeEpochNumber, EpochAfterFreeze());
    require(!$isWithdrawalSpent[_withdrawalId], WithdrawalAlreadyClaimed());
    $isWithdrawalSpent[_withdrawalId] = true;

    DataStructures.L2ToL1Msg memory message = _buildWithdrawalMessage(_content);
    bytes32 messageHash = Hash.sha256ToField(message);

    _validateWithdrawalTeeSignature($freezeArchive, _withdrawalId, messageHash, _teeSignature);

    if (_epochNumber == $freezeEpochNumber) {
      // Freeze-epoch messages: prove membership against the epoch out hash pinned at freeze time, so only the messages
      // accumulated up to the freeze time count.
      require(_frozenPath.length == _currentPath.length, FrozenPathLengthMismatch());
      MerkleLib.verifyMembership(_frozenPath, messageHash, _leafIndex, $epochOutHashAtFreezeTime);
    }

    OUTBOX.consume(message, Epoch.wrap(_epochNumber), _leafIndex, _currentPath);

    UNDERLYING.safeTransfer(_content.recipient, _content.amount);

    emit WithdrawFromAztec(_content.recipient, _content.amount);
  }

  /// @dev A TEE counts as active if it has been registered (`pcr0Hash != 0`). Registration
  ///      requires an approved PCR0, and the allow-list is append-only, so a non-zero binding
  ///      implies an approved measurement.
  function isTeeActive(address _tee) external view override(ITEEPortal) returns (bool) {
    return $teeBindings[_tee].pcr0Hash != bytes32(0);
  }

  /// @dev Like `isTeeActive`, but reverts with `UnregisteredTEE` for an unknown signer. Use at
  ///      TEE-signature gates so callers get an explicit "you signed with the wrong key" error
  ///      instead of a generic revert.
  function _assertTeeActive(address _tee) internal view {
    require($teeBindings[_tee].pcr0Hash != bytes32(0), UnregisteredTEE());
  }

  function _buildWithdrawalMessage(WithdrawContent calldata _content)
    internal
    view
    returns (DataStructures.L2ToL1Msg memory)
  {
    return DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: $l2Bridge, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
      content: Hash.sha256ToField(
        abi.encodeWithSignature(
          "withdraw(address,uint256,uint256)", _content.recipient, _content.amount, _content.randomness
        )
      )
    });
  }

  function _validateWithdrawalTeeSignature(
    bytes32 _archiveRoot,
    bytes32 _withdrawalId,
    bytes32 _messageHash,
    bytes calldata _teeSignature
  ) internal view {
    bytes32 finalDigest = sha256(
      abi.encodePacked(TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED, _archiveRoot, _withdrawalId, _messageHash)
    );
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertTeeActive(signer);
  }
}
