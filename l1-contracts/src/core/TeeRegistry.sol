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

contract TeeRegistry is Ownable, ITeeRegistry {
  uint256 public constant TEE_ATTESTATION_MAX_AGE = 1 hours;

  ICertManager public immutable TEE_CERT_MANAGER;

  INitroValidator public immutable TEE_NITRO_VALIDATOR;

  IInbox public immutable INBOX;

  uint256 public immutable ROLLUP_VERSION;

  bytes32 public immutable L2_MIRROR;

  mapping(bytes32 pcr0Hash => bool approved) public $approvedTeePcr0;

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

  function approveTeePcr0(bytes32 _pcr0Hash) external override(ITeeRegistry) onlyOwner {
    TEERegistrationLib.approvePcr0($approvedTeePcr0, _pcr0Hash);
  }

  function verifyTeeCACert(bytes calldata _cert, bytes32 _parentCertHash)
    external
    override(ITeeRegistry)
    returns (bytes32 certHash)
  {
    return TEERegistrationLib.verifyCACert(TEE_CERT_MANAGER, _cert, _parentCertHash);
  }

  function verifyTeeClientCert(bytes calldata _cert, bytes32 _parentCertHash)
    external
    override(ITeeRegistry)
    returns (bytes32 certHash)
  {
    return TEERegistrationLib.verifyClientCert(TEE_CERT_MANAGER, _cert, _parentCertHash);
  }

  function verifyTeeAttestationHash(bytes calldata _attestationTbs)
    external
    override(ITeeRegistry)
    returns (bytes32 attestationTbsKeccak)
  {
    return TEERegistrationLib.verifyAttestationHash(TEE_NITRO_VALIDATOR, _attestationTbs);
  }

  function verifyTeeAttestationSig(bytes32 _attestationTbsKeccak, bytes calldata _signature, bytes32 _leafCertHash)
    external
    override(ITeeRegistry)
  {
    TEERegistrationLib.verifyAttestationSig(TEE_NITRO_VALIDATOR, _attestationTbsKeccak, _signature, _leafCertHash);
  }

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
