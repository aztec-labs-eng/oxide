// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {ITeeRegistry} from "@core/interfaces/ITeeRegistry.sol";
import {INitroValidator, TEERegistrationLib} from "@core/lib/TEERegistrationLib.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@core/lib/Errors.sol";

/**
 * @title TeeRegistry
 * @notice A central registry for the rollup: it holds the one Nitro PCR0 measurement it trusts, fixed at
 *         construction, and links signers to it. Portals use it to verify the signatures they receive. It has
 *         a mirror on L2, `L2_MIRROR`, fed by L1→L2 messages.
 */
contract TeeRegistry is ITeeRegistry {
  /// @notice Oldest attestation timestamp `registerTee` accepts, relative to `block.timestamp`.
  uint256 public constant TEE_ATTESTATION_MAX_AGE = 1 hours;

  /// @notice The verifier and cache for the Nitro certificate chain.
  ICertManager public immutable TEE_CERT_MANAGER;
  /// @notice The validator for Nitro attestation documents.
  INitroValidator public immutable TEE_NITRO_VALIDATOR;
  /// @notice Inbox of the rollup at `ROLLUP_VERSION`, where registration messages to `L2_MIRROR` go.
  IInbox public immutable INBOX;
  /// @notice The rollup version this registry serves. One registry per rollup.
  uint256 public immutable ROLLUP_VERSION;
  /// @notice The L2 `TeeRegistryMirror` that consumes this registry's messages.
  bytes32 public immutable L2_MIRROR;
  /// @notice `keccak256(PCR0)` of the only enclave image this registry accepts attestations from.
  bytes32 public immutable override(ITeeRegistry) PCR0_HASH;

  /// @notice Announces a signer this registry accepted, and the L1→L2 message that told the mirror.
  event TEEAdded(
    address indexed tee,
    bytes32 pubKeyX,
    bytes32 pubKeyY,
    bytes32 encPubKeyX,
    bytes32 encPubKeyY,
    bytes32 messageKey,
    uint256 index
  );

  /// @notice Signer eth address → the keys it attested to. Insert-only, written by `registerTee`.
  mapping(address tee => TEERegistrationLib.TEEKeys keys) public $teeKeys;

  constructor(
    bytes32 _pcr0Hash,
    ICertManager _certManager,
    INitroValidator _nitroValidator,
    IRegistry _registry,
    uint256 _rollupVersion,
    bytes32 _l2Mirror
  ) {
    TEERegistrationLib.validatePcr0Hash(_pcr0Hash);
    require(address(_certManager) != address(0), Errors.TeeRegistry__ZeroCertManager());
    require(address(_nitroValidator) != address(0), Errors.TeeRegistry__ZeroNitroValidator());
    require(address(_nitroValidator.certManager()) == address(_certManager), Errors.TeeRegistry__CertManagerMismatch());
    require(_l2Mirror != bytes32(0), Errors.TeeRegistry__ZeroL2Mirror());
    TEE_CERT_MANAGER = _certManager;
    TEE_NITRO_VALIDATOR = _nitroValidator;
    ROLLUP_VERSION = _rollupVersion;
    INBOX = IRollup(address(_registry.getRollup(_rollupVersion))).getInbox();
    require(address(INBOX) != address(0), Errors.TeeRegistry__ZeroInbox());
    L2_MIRROR = _l2Mirror;
    PCR0_HASH = _pcr0Hash;
  }

  /// @inheritdoc ITeeRegistry
  function verifyTeeCACert(bytes calldata _cert, bytes32 _parentCertHash)
    external
    override(ITeeRegistry)
    returns (bytes32 certHash)
  {
    return TEERegistrationLib.verifyCACert(TEE_CERT_MANAGER, _cert, _parentCertHash);
  }

  /// @inheritdoc ITeeRegistry
  function verifyTeeClientCert(bytes calldata _cert, bytes32 _parentCertHash)
    external
    override(ITeeRegistry)
    returns (bytes32 certHash)
  {
    return TEERegistrationLib.verifyClientCert(TEE_CERT_MANAGER, _cert, _parentCertHash);
  }

  /// @inheritdoc ITeeRegistry
  function verifyTeeAttestationHash(bytes calldata _attestationTbs)
    external
    override(ITeeRegistry)
    returns (bytes32 attestationTbsKeccak)
  {
    return TEERegistrationLib.verifyAttestationHash(TEE_NITRO_VALIDATOR, _attestationTbs);
  }

  /// @inheritdoc ITeeRegistry
  function verifyTeeAttestationSig(bytes32 _attestationTbsKeccak, bytes calldata _signature, bytes32 _leafCertHash)
    external
    override(ITeeRegistry)
  {
    TEERegistrationLib.verifyAttestationSig(TEE_NITRO_VALIDATOR, _attestationTbsKeccak, _signature, _leafCertHash);
  }

  /// @inheritdoc ITeeRegistry
  function registerTee(
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    bytes32 _teePubKeyX,
    bytes32 _teePubKeyY,
    bytes32 _encPubKeyX,
    bytes32 _encPubKeyY
  ) external override(ITeeRegistry) returns (bytes32 key, uint256 index) {
    TEERegistrationLib.TEEKeys memory keys = TEERegistrationLib.TEEKeys({
      pubKeyX: _teePubKeyX, pubKeyY: _teePubKeyY, encPubKeyX: _encPubKeyX, encPubKeyY: _encPubKeyY
    });
    bytes32 pcr0Hash = TEERegistrationLib.validateAttestation(
      TEE_NITRO_VALIDATOR, TEE_ATTESTATION_MAX_AGE, _attestationTbs, _signature, keys
    );
    require(pcr0Hash == PCR0_HASH, Errors.TEERegistration__UnapprovedTEEPcr0(pcr0Hash));
    (key, index) = _recordTee(keys);
  }

  /// @inheritdoc ITeeRegistry
  function isTeeRegistered(address _tee) public view override(ITeeRegistry) returns (bool) {
    // A stored pubkey is the registered flag: `validateAttestation` rejects the point at infinity, so a
    // registered TEE never has both coordinates zero.
    TEERegistrationLib.TEEKeys storage keys = $teeKeys[_tee];
    return keys.pubKeyX != bytes32(0) || keys.pubKeyY != bytes32(0);
  }

  function _recordTee(TEERegistrationLib.TEEKeys memory _keys) private returns (bytes32 key, uint256 index) {
    address tee = TEERegistrationLib.teeAddress(_keys);
    require(!isTeeRegistered(tee), Errors.TEERegistration__AlreadyRegistered());
    $teeKeys[tee] = _keys;

    // L2 mirror message commits the secp256k1 pubkey (`pubKeyX/Y`) — same fields user_data binds.
    // L2 doesn't need the eth address; it derives the same identity from the pubkey when needed.
    bytes32 contentHash =
      Hash.sha256ToField(abi.encodeWithSignature("register_signer(bytes32,bytes32)", _keys.pubKeyX, _keys.pubKeyY));

    (key, index) = INBOX.sendL2Message(
      DataStructures.L2Actor({actor: L2_MIRROR, version: ROLLUP_VERSION}),
      contentHash,
      OxideConstants.PORTAL_CONSTANT_SECRET_HASH
    );

    emit TEEAdded(tee, _keys.pubKeyX, _keys.pubKeyY, _keys.encPubKeyX, _keys.encPubKeyY, key, index);
  }
}
