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
   *      Mirrored in `yarn-project/tee/src/types.ts` as `BRIDGE_CONSTANT_SECRET_HASH`
   *      (and `BRIDGE_CONSTANT_SECRET = Fr.ZERO`). The jest test in
   *      `yarn-project/tee/src/types.test.ts` asserts computeSecretHash(secret) equals the
   *      hardcoded hash; keep this value in sync with that file when changing.
   */
  bytes32 public constant CONSTANT_SECRET_HASH =
    bytes32(0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250);

  /// @notice Domain byte for final L1 withdrawal attestations; must match `oxide/digest.ts`.
  uint8 public constant TEE_SIG_DOMAIN_EXIT_FINALIZED = 2;

  /// @notice Domain byte for frozen-notes-escape-door attestations; must match `oxide/digest.ts`.
  uint8 public constant TEE_SIG_DOMAIN_FROZEN_NOTES_ESCAPE_DOOR = 3;

  /// @notice Domain byte for frozen-message-escape-door attestations; must match `oxide/digest.ts`.
  uint8 public constant TEE_SIG_DOMAIN_FROZEN_MESSAGE_ESCAPE_DOOR = 4;

  /// @notice Domain byte for unprocessed-message-escape-door attestations; must match `oxide/digest.ts`.
  uint8 public constant TEE_SIG_DOMAIN_UNPROCESSED_MESSAGE_ESCAPE_DOOR = 5;

  /// @notice Number of source nullifier slots exposed by the frozen-notes-escape-door Noir circuit.
  uint256 public constant FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT = 10;

  /// @notice Number of public inputs passed to the frozen-notes-escape-door Noir verifier.
  /// @dev Layout: [chain_id, rollup_version, l2_contract_address, frozen_archive_root, amount, recipient,
  ///       n_0..n_{NULLIFIER_COUNT-1}].
  uint256 public constant FROZEN_NOTES_ESCAPE_DOOR_PUBLIC_INPUT_COUNT = FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT + 6;

  /// @notice Number of public inputs passed to the frozen-message Noir verifier.
  /// @dev Layout: [chain_id, rollup_version, l2_contract_address, frozen_archive_root, amount, recipient,
  ///       siloed_nullifier]. One deposit per proof.
  uint256 public constant FROZEN_MESSAGE_ESCAPE_DOOR_PUBLIC_INPUT_COUNT = 7;

  /// @notice Number of public inputs passed to the unprocessed-message Noir verifier.
  /// @dev Layout: [chain_id, rollup_version, l2_contract_address, archive_root, amount, recipient,
  ///       message_hash, message_leaf_index, freeze_block_number]. One deposit per proof.
  uint256 public constant UNPROCESSED_MESSAGE_ESCAPE_DOOR_PUBLIC_INPUT_COUNT = 9;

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

  /// @notice Noir verifier for frozen archive note escape doors.
  IVerifier public immutable FROZEN_NOTES_ESCAPE_DOOR_VERIFIER;

  /// @notice Noir verifier for frozen-message refunds on a frozen archive.
  IVerifier public immutable FROZEN_MESSAGE_ESCAPE_DOOR_VERIFIER;

  /// @notice Noir verifier for unprocessed-message refunds (deposit posted to L1 inbox but never
  ///         absorbed into a proven L2 block before freeze).
  IVerifier public immutable UNPROCESSED_MESSAGE_ESCAPE_DOOR_VERIFIER;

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

  /// @notice Address of the paired L2 `OxideBridge` contract.
  bytes32 public $l2Bridge;

  /// @notice Whether `initialize` has been called.
  bool public $initialized;

  /// @notice Withdrawal digests already finalized on L1.
  /// @dev This replay guard is independent of outbox leaf consumption.
  mapping(bytes32 digest => bool spent) public $isWithdrawalSpent;

  /// @notice Nullifiers already spent through a forced exit (frozen-notes or frozen-message).
  /// @dev Per-nullifier replay protection for both escape routes — an `AssertedNote` siloed
  ///      nullifier proven via the frozen-notes circuit lands here, and so does the siloed L1->L2
  ///      message nullifier proven via the frozen-message circuit. A given deposit can only
  ///      ever use one of the two routes (it was either claimed on L2 before freeze, in which case
  ///      only the resulting note's frozen-note-escape-door applies, or it was not claimed, in which case
  ///      only the frozen-message-escape-door applies), and the two nullifier domains are
  ///      cryptographically disjoint (different poseidon domain separators), so a single shared
  ///      map is simpler than two parallel maps without weakening any guarantee.
  mapping(bytes32 nullifier => bool spent) public $isForcedExitNullifierSpent;

  /// @notice L1->L2 message hashes already refunded through `withdrawUnprocessedMessage`.
  /// @dev Replay protection for the unprocessed-message escape door. Disjoint from
  ///      `$isForcedExitNullifierSpent` (different value domain - L1->L2 message hashes vs
  ///      siloed L2 nullifiers - and a given deposit is structurally exclusive between the two
  ///      routes: either its message hash is at `messageLeafIndex` in the frozen archive's
  ///      `l1_to_l2_message_tree` (frozen-message path) or that slot is empty (unprocessed-message
  ///      path), never both).
  mapping(bytes32 messageHash => bool refunded) public $isUnprocessedMessageRefunded;

  /// @notice Whether the portal has been frozen for old-rollup recovery.
  bool public $frozen;

  /// @notice Proven checkpoint captured when the portal was frozen.
  uint256 public $freezeCheckpointNumber;

  /// @notice Epoch containing the frozen proven checkpoint.
  uint256 public $freezeEpochNumber;

  /// @notice Proven archive captured when the portal was frozen.
  bytes32 public $freezeArchive;

  /// @notice Accumulated epoch out hash captured when the portal was frozen.
  bytes32 public $freezeEpochOutHash;

  /// @notice L2 block number of the last block in the proven freeze checkpoint.
  /// @dev Supplied by the freezer (no `IRollup` accessor exposes this today - see DESIGN.md).
  ///      Only consumed by `withdrawUnprocessedMessage`, which uses it to pin the Noir circuit's
  ///      anchor block to the freeze block so the `next_available_leaf_index` boundary the circuit
  ///      reads is the maximum reachable under `$freezeArchive`. Other escape doors do not depend
  ///      on this value, so a wrong/zero entry from a malicious freezer disables the
  ///      unprocessed-message path but does not affect the rest.
  uint256 public $freezeBlockNumber;

  /// @notice Emitted once when the portal is bound to its L2 counterpart.
  event Initialized(bytes32 l2Bridge);

  /// @notice Emitted when the portal freezes normal operation for old-rollup recovery.
  event Frozen(uint256 indexed checkpointNumber, uint256 indexed epochNumber, bytes32 archive, bytes32 epochOutHash);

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
  /// @notice Raised when the recovered signer is registered but its PCR0 is not in
  ///         `$approvedTeePcr0`. Revoking a PCR0 disables every binding minted under it instantly,
  ///         without having to walk the bindings map.
  error DisabledTEE();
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
  /// @notice Raised when a frozen-notes escape-door does not publish any note nullifier.
  error EmptyFrozenNotesEscapeDoorNullifiers();
  /// @notice Raised when a frozen-notes escape-door publishes more nullifiers than the Noir circuit accepts.
  error TooManyFrozenNotesEscapeDoorNullifiers(uint256 count);
  /// @notice Raised when a forced exit (frozen-notes or frozen-message) includes the zero padding value as an active
  /// nullifier.
  error ZeroForcedExitNullifier();
  /// @notice Raised when a forced exit (frozen-notes or frozen-message) tries to reuse an already spent nullifier.
  error ForcedExitNullifierAlreadySpent(bytes32 nullifier);
  /// @notice Raised when the Noir frozen-notes verifier rejects the proof.
  error InvalidFrozenNotesEscapeDoorProof();

  /// @notice Raised when the Noir frozen-message verifier rejects the proof.
  error InvalidFrozenMessageEscapeDoorProof();

  /// @notice Raised when the Noir unprocessed-message verifier rejects the proof.
  error InvalidUnprocessedMessageEscapeDoorProof();
  /// @notice Raised when an unprocessed-message refund supplies the zero message hash.
  error ZeroUnprocessedMessageHash();
  /// @notice Raised when an unprocessed-message refund tries to reuse an already-refunded message hash.
  error UnprocessedMessageAlreadyRefunded(bytes32 messageHash);
  /// @notice Raised when an unprocessed-message refund targets the L1 inbox's still-in-progress
  ///         checkpoint, whose root can still move as other portals submit messages.
  error InboxCheckpointStillOpen(uint256 checkpointNumber);
  /// @notice Raised when an unprocessed-message refund is attempted before the freeze block
  ///         number has been recorded (e.g. permissionless freeze ran with `_provenBlockNumber=0`).
  error FreezeBlockNumberNotCommitted();

  /// @notice Aztec-side wiring passed to the constructor as a struct so the constructor stays
  ///         under solc's stack-depth limit.
  struct AztecWiring {
    IInbox inbox;
    IOutbox outbox;
    IRollup rollup;
    IRegistry registry;
    IVerifier frozenNotesEscapeDoorVerifier;
    IVerifier frozenMessageEscapeDoorVerifier;
    IVerifier unprocessedMessageEscapeDoorVerifier;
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
    FROZEN_NOTES_ESCAPE_DOOR_VERIFIER = _aztec.frozenNotesEscapeDoorVerifier;
    FROZEN_MESSAGE_ESCAPE_DOOR_VERIFIER = _aztec.frozenMessageEscapeDoorVerifier;
    UNPROCESSED_MESSAGE_ESCAPE_DOOR_VERIFIER = _aztec.unprocessedMessageEscapeDoorVerifier;
    ROLLUP_VERSION = _aztec.rollupVersion;
  }

  /// @notice Add or remove a Nitro PCR0 measurement that may register TEEs permissionlessly.
  function setApprovedTeePcr0(bytes32 _pcr0Hash, bool _approved) external override(ITEEPortal) onlyOwner {
    TEERegistrationLib.setApprovedPcr0($approvedTeePcr0, _pcr0Hash, _approved);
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
    bytes32 _x25519PubKey
  ) external override(ITEEPortal) returns (bytes32 key, uint256 index) {
    require($initialized, Uninitialized());
    TEERegistrationLib.TEEKeys memory keys =
      TEERegistrationLib.TEEKeys({pubKeyX: _teePubKeyX, pubKeyY: _teePubKeyY, x25519PubKey: _x25519PubKey});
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
    address _recipient,
    uint256 _amount,
    uint256 _epochNumber,
    uint256 _leafIndex,
    bytes32[] calldata _path,
    uint256 _checkpointNumber,
    bytes32 _withdrawalDigest,
    bytes calldata _teeSignature
  ) external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require(!$frozen, FrozenPortal());
    require(!$isWithdrawalSpent[_withdrawalDigest], WithdrawalAlreadyClaimed());
    $isWithdrawalSpent[_withdrawalDigest] = true;

    DataStructures.L2ToL1Msg memory message = _buildWithdrawalMessage(_recipient, _amount);

    bytes32 archiveRoot = ROLLUP.archiveAt(_checkpointNumber);
    require(archiveRoot != bytes32(0), UnknownCheckpoint());
    // If not proven we should be failing at the OUTBOX anyway, but fails earlier and more explicit here.
    require(_checkpointNumber <= ROLLUP.getProvenCheckpointNumber(), UnprovenCheckpoint());

    bytes32 messageHash = Hash.sha256ToField(message);
    _validateWithdrawalTeeSignature(archiveRoot, _withdrawalDigest, messageHash, _teeSignature);

    OUTBOX.consume(message, Epoch.wrap(_epochNumber), _leafIndex, _path);

    UNDERLYING.safeTransfer(_recipient, _amount);

    emit WithdrawFromAztec(_recipient, _amount);
  }

  /**
   * @notice Freeze normal portal operation and snapshot the old rollup's proven outbox boundary.
   * @dev The owner may freeze explicitly. Otherwise the old rollup must already be non-canonical.
   *      `_provenBlockNumber` is the L2 block number of the last block in the proven freeze
   *      checkpoint. It is consumed only by `withdrawUnprocessedMessage` (to pin the Noir
   *      circuit's anchor block); other escape doors do not depend on it. There is no `IRollup`
   *      accessor for this value today, so the freezer supplies it - the value is publicly
   *      verifiable off-chain against the rollup's archive. A wrong/zero entry disables only
   *      the unprocessed-message escape door; pass `0` if that path is not needed (e.g. quick
   *      permissionless freeze where the unprocessed-message recovery will run later via an
   *      owner-driven redeploy).
   */
  function freeze(uint256 _provenBlockNumber) external override(ITEEPortal) {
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
    $freezeEpochOutHash = checkpoint.outHash;
    $freezeBlockNumber = _provenBlockNumber;

    emit Frozen(checkpointNumber, epochNumber, archiveRoot, checkpoint.outHash);
  }

  /**
   * @notice Exit directly from notes proven against the frozen archive.
   * @dev Public inputs are encoded for the Noir verifier as
   *      `[chain_id, rollup_version, l2_bridge, archive, amount, recipient, nullifier_0, ..., nullifier_n]`.
   */
  function withdrawFrozenNotes(
    address _recipient,
    uint256 _amount,
    bytes32[] calldata _nullifiers,
    bytes calldata _proof,
    bytes calldata _teeSignature
  ) external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require($frozen, NotFrozen());
    require(_nullifiers.length > 0, EmptyFrozenNotesEscapeDoorNullifiers());
    require(
      _nullifiers.length <= FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT,
      TooManyFrozenNotesEscapeDoorNullifiers(_nullifiers.length)
    );

    bytes32[] memory publicInputs = new bytes32[](FROZEN_NOTES_ESCAPE_DOOR_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(ROLLUP_VERSION);
    publicInputs[2] = $l2Bridge;
    publicInputs[3] = $freezeArchive;
    publicInputs[4] = bytes32(_amount);
    publicInputs[5] = bytes32(uint256(uint160(_recipient)));

    for (uint256 i = 0; i < _nullifiers.length; i++) {
      bytes32 nullifier = _nullifiers[i];
      require(nullifier != bytes32(0), ZeroForcedExitNullifier());
      publicInputs[i + 6] = nullifier;
      require(!$isForcedExitNullifierSpent[nullifier], ForcedExitNullifierAlreadySpent(nullifier));
      $isForcedExitNullifierSpent[nullifier] = true;
    }

    bytes32 finalDigest = sha256(abi.encodePacked(TEE_SIG_DOMAIN_FROZEN_NOTES_ESCAPE_DOOR, publicInputs));
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertTeeActive(signer);

    require(FROZEN_NOTES_ESCAPE_DOOR_VERIFIER.verify(_proof, publicInputs), InvalidFrozenNotesEscapeDoorProof());

    UNDERLYING.safeTransfer(_recipient, _amount);

    emit WithdrawFromAztec(_recipient, _amount);
  }

  /**
   * @notice Refund an L1 deposit whose L1->L2 message was never claimed on L2 before the portal froze.
   * @dev Public inputs are encoded for the Noir verifier as
   *      `[chain_id, rollup_version, l2_bridge, archive, amount, recipient, siloed_nullifier]`.
   *      One deposit per proof (the circuit is bound to a single message). `_siloedNullifier` is the
   *      L2 nullifier `consume_l1_to_l2_message` would emit for this deposit; marking it spent in
   *      `$isForcedExitNullifierSpent` prevents the same frozen message from being refunded twice.
   */
  function withdrawFrozenMessage(
    address _recipient,
    uint256 _amount,
    bytes32 _siloedNullifier,
    bytes calldata _proof,
    bytes calldata _teeSignature
  ) external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require($frozen, NotFrozen());
    require(_siloedNullifier != bytes32(0), ZeroForcedExitNullifier());
    require(!$isForcedExitNullifierSpent[_siloedNullifier], ForcedExitNullifierAlreadySpent(_siloedNullifier));
    $isForcedExitNullifierSpent[_siloedNullifier] = true;

    bytes32[] memory publicInputs = new bytes32[](FROZEN_MESSAGE_ESCAPE_DOOR_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(ROLLUP_VERSION);
    publicInputs[2] = $l2Bridge;
    publicInputs[3] = $freezeArchive;
    publicInputs[4] = bytes32(_amount);
    publicInputs[5] = bytes32(uint256(uint160(_recipient)));
    publicInputs[6] = _siloedNullifier;

    bytes32 finalDigest = sha256(abi.encodePacked(TEE_SIG_DOMAIN_FROZEN_MESSAGE_ESCAPE_DOOR, publicInputs));
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertTeeActive(signer);

    require(FROZEN_MESSAGE_ESCAPE_DOOR_VERIFIER.verify(_proof, publicInputs), InvalidFrozenMessageEscapeDoorProof());

    UNDERLYING.safeTransfer(_recipient, _amount);

    emit WithdrawFromAztec(_recipient, _amount);
  }

  /**
   * @notice Refund an L1 deposit whose L1->L2 message landed in the L1 inbox but was never
   *         absorbed into a proven L2 block before the portal froze (the "frozen rollup inbox lag"
   *         edge case).
   * @dev Two-layer check, neither sufficient alone:
   *      - L1: the supplied `_messageHash` is at `(_messageLeafIndex % SUBTREE_SIZE)` in
   *        `INBOX.getRoot(checkpointNumber)` for a closed inbox checkpoint
   *        (`checkpointNumber < INBOX.getInProgress()`). Proves the deposit actually landed
   *        on L1 - the in-progress checkpoint's root can still move as other senders submit
   *        messages, so it is rejected.
   *      - Noir: `_messageLeafIndex >= freezeBlock.state.l1_to_l2_message_tree.next_available_leaf_index`,
   *        proven against the freeze block (pinned by `$freezeBlockNumber`). Proves the rollup
   *        never absorbed this deposit into the L2 message tree before freezing.
   *      Public inputs are encoded for the Noir verifier as
   *      `[chain_id, rollup_version, l2_bridge, archive, amount, recipient, messageHash,
   *        messageLeafIndex, freezeBlockNumber]`. One deposit per proof.
   *      Replay protection uses a dedicated `$isUnprocessedMessageRefunded` map keyed by
   *      `_messageHash` (the L1->L2 message hash is globally unique per deposit).
   */
  function withdrawUnprocessedMessage(
    address _recipient,
    uint256 _amount,
    bytes32 _messageHash,
    uint256 _messageLeafIndex,
    bytes32[] calldata _inboxSiblingPath,
    bytes calldata _proof,
    bytes calldata _teeSignature
  ) external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require($frozen, NotFrozen());
    require($freezeBlockNumber != 0, FreezeBlockNumberNotCommitted());
    require(_messageHash != bytes32(0), ZeroUnprocessedMessageHash());
    require(!$isUnprocessedMessageRefunded[_messageHash], UnprocessedMessageAlreadyRefunded(_messageHash));
    $isUnprocessedMessageRefunded[_messageHash] = true;

    _verifyInboxMembership(_messageHash, _messageLeafIndex, _inboxSiblingPath);

    bytes32[] memory publicInputs =
      _unprocessedMessageEscapeDoorPublicInputs(_recipient, _amount, _messageHash, _messageLeafIndex);

    _validateUnprocessedMessageEscapeDoorTeeSignature(publicInputs, _teeSignature);

    require(
      UNPROCESSED_MESSAGE_ESCAPE_DOOR_VERIFIER.verify(_proof, publicInputs), InvalidUnprocessedMessageEscapeDoorProof()
    );

    UNDERLYING.safeTransfer(_recipient, _amount);

    emit WithdrawFromAztec(_recipient, _amount);
  }

  /// @dev L1-side proof for the unprocessed-message escape door: prove the deposit landed in the
  ///      L1 inbox at a closed checkpoint by verifying `_messageHash` is at `messageLeafIndex %
  ///      SUBTREE_SIZE` in `INBOX.getRoot(checkpointNumber)`.
  function _verifyInboxMembership(
    bytes32 _messageHash,
    uint256 _messageLeafIndex,
    bytes32[] calldata _inboxSiblingPath
  ) internal view {
    uint256 subtreeSize = 1 << Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT;
    uint256 checkpointNumber = (_messageLeafIndex / subtreeSize) + Constants.INITIAL_CHECKPOINT_NUMBER;
    require(checkpointNumber < INBOX.getInProgress(), InboxCheckpointStillOpen(checkpointNumber));
    MerkleLib.verifyMembership(
      _inboxSiblingPath, _messageHash, _messageLeafIndex % subtreeSize, INBOX.getRoot(checkpointNumber)
    );
  }

  /// @dev Build the 9-slot public-input vector the unprocessed-message Noir verifier consumes and
  ///      the TEE signs over. Split out so `withdrawUnprocessedMessage`'s stack frame stays under
  ///      solc's stack-depth limit.
  function _unprocessedMessageEscapeDoorPublicInputs(
    address _recipient,
    uint256 _amount,
    bytes32 _messageHash,
    uint256 _messageLeafIndex
  ) internal view returns (bytes32[] memory) {
    bytes32[] memory publicInputs = new bytes32[](UNPROCESSED_MESSAGE_ESCAPE_DOOR_PUBLIC_INPUT_COUNT);
    publicInputs[0] = bytes32(block.chainid);
    publicInputs[1] = bytes32(ROLLUP_VERSION);
    publicInputs[2] = $l2Bridge;
    publicInputs[3] = $freezeArchive;
    publicInputs[4] = bytes32(_amount);
    publicInputs[5] = bytes32(uint256(uint160(_recipient)));
    publicInputs[6] = _messageHash;
    publicInputs[7] = bytes32(_messageLeafIndex);
    publicInputs[8] = bytes32($freezeBlockNumber);
    return publicInputs;
  }

  function _validateUnprocessedMessageEscapeDoorTeeSignature(
    bytes32[] memory _publicInputs,
    bytes calldata _teeSignature
  ) internal view {
    bytes32 finalDigest = sha256(abi.encodePacked(TEE_SIG_DOMAIN_UNPROCESSED_MESSAGE_ESCAPE_DOOR, _publicInputs));
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertTeeActive(signer);
  }

  /**
   * @notice Recover a proven pre-freeze L2 -> L1 withdrawal after normal operation has stopped.
   * @dev For the freeze epoch, `_frozenPath` proves the same occurrence against the frozen
   *      epoch out hash. `_currentPath` is then consumed through the outbox so the normal
   *      outbox nullifier remains the source of truth for replay protection.
   */
  function withdrawPendingMessage(
    address _recipient,
    uint256 _amount,
    uint256 _epochNumber,
    uint256 _leafIndex,
    bytes32[] calldata _frozenPath,
    bytes32[] calldata _currentPath,
    bytes32 _withdrawalDigest,
    bytes calldata _teeSignature
  ) external override(ITEEPortal) {
    require($initialized, Uninitialized());
    require($frozen, NotFrozen());
    require(_epochNumber <= $freezeEpochNumber, EpochAfterFreeze());
    require(!$isWithdrawalSpent[_withdrawalDigest], WithdrawalAlreadyClaimed());
    $isWithdrawalSpent[_withdrawalDigest] = true;

    DataStructures.L2ToL1Msg memory message = _buildWithdrawalMessage(_recipient, _amount);
    bytes32 messageHash = Hash.sha256ToField(message);

    _validateWithdrawalTeeSignature($freezeArchive, _withdrawalDigest, messageHash, _teeSignature);

    if (_epochNumber == $freezeEpochNumber) {
      require(_frozenPath.length == _currentPath.length, FrozenPathLengthMismatch());
      MerkleLib.verifyMembership(_frozenPath, messageHash, _leafIndex, $freezeEpochOutHash);
    }

    OUTBOX.consume(message, Epoch.wrap(_epochNumber), _leafIndex, _currentPath);

    UNDERLYING.safeTransfer(_recipient, _amount);

    emit WithdrawFromAztec(_recipient, _amount);
  }

  /// @dev A TEE counts as active iff it has been registered (`pcr0Hash != 0`) AND that PCR0 is
  ///      still in the approved set. Removing the PCR0 from `$approvedTeePcr0` instantly disables
  ///      every binding minted under it.
  function isTeeActive(address _tee) external view override(ITEEPortal) returns (bool) {
    bytes32 pcr0Hash = $teeBindings[_tee].pcr0Hash;
    return pcr0Hash != bytes32(0) && $approvedTeePcr0[pcr0Hash];
  }

  /// @dev Like `isTeeActive`, but reverts with the precise reason — `UnregisteredTEE` for an
  ///      unknown signer, `DisabledTEE` for a known signer whose PCR0 has been revoked. Use at
  ///      TEE-signature gates so callers can distinguish "you signed with the wrong key" from
  ///      "we revoked this enclave image."
  function _assertTeeActive(address _tee) internal view {
    bytes32 pcr0Hash = $teeBindings[_tee].pcr0Hash;
    require(pcr0Hash != bytes32(0), UnregisteredTEE());
    require($approvedTeePcr0[pcr0Hash], DisabledTEE());
  }

  function _buildWithdrawalMessage(address _recipient, uint256 _amount)
    internal
    view
    returns (DataStructures.L2ToL1Msg memory)
  {
    return DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: $l2Bridge, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
      content: Hash.sha256ToField(abi.encodeWithSignature("withdraw(address,uint256)", _recipient, _amount))
    });
  }

  function _validateWithdrawalTeeSignature(
    bytes32 _archiveRoot,
    bytes32 _withdrawalDigest,
    bytes32 _messageHash,
    bytes calldata _teeSignature
  ) internal view {
    bytes32 finalDigest = sha256(
      abi.encodePacked(TEE_SIG_DOMAIN_EXIT_FINALIZED, _archiveRoot, _withdrawalDigest, _messageHash)
    );
    address signer = ECDSA.recover(finalDigest, _teeSignature);
    _assertTeeActive(signer);
  }
}
