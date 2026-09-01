// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {ITeeRegistry} from "@core/interfaces/ITeeRegistry.sol";
import {INitroValidator, TEERegistrationLib} from "@core/lib/TEERegistrationLib.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@core/lib/Errors.sol";

/**
 * @title TeeRegistry
 * @notice A central registry for the rollup: it records Nitro PCR0 measurements and links signers to them. Portals
 *         use it to verify the signatures they receive. It has a mirror on L2, `L2_MIRROR`, fed by L1→L2 messages.
 */
contract TeeRegistry is Ownable, ITeeRegistry {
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

  /// @notice `keccak256(PCR0)` → approved. Append-only, written by `approveTeePcr0`.
  mapping(bytes32 pcr0Hash => bool approved) public $approvedTeePcr0;
  /// @notice Signer eth address → binding. Insert-only, written by `registerTee`.
  mapping(address tee => TEERegistrationLib.TEEBinding binding) public $teeBindings;

  constructor(
    address _owner,
    ICertManager _certManager,
    INitroValidator _nitroValidator,
    IRegistry _registry,
    uint256 _rollupVersion,
    bytes32 _l2Mirror
  ) Ownable(_owner) {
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
  }

  /// @inheritdoc ITeeRegistry
  function approveTeePcr0(bytes32 _pcr0Hash) external override(ITeeRegistry) onlyOwner {
    TEERegistrationLib.approvePcr0($approvedTeePcr0, _pcr0Hash);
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
    (, key, index) =
      TEERegistrationLib.registerTee(_attestationTbs, _signature, $approvedTeePcr0, $teeBindings, _context(), keys);
  }

  /// @inheritdoc ITeeRegistry
  function isTeeActive(address _tee) external view override(ITeeRegistry) returns (bool) {
    return $teeBindings[_tee].pcr0Hash != bytes32(0);
  }

  function _context() internal view returns (TEERegistrationLib.RegistrationContext memory) {
    return TEERegistrationLib.RegistrationContext({
      validator: TEE_NITRO_VALIDATOR,
      inbox: INBOX,
      l2Recipient: L2_MIRROR,
      rollupVersion: ROLLUP_VERSION,
      constantSecretHash: OxideConstants.PORTAL_CONSTANT_SECRET_HASH,
      maxAttestationAge: TEE_ATTESTATION_MAX_AGE
    });
  }
}
