// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {CborElement, LibCborElement} from "@nitro-validator/CborDecode.sol";
import {Errors} from "@core/lib/Errors.sol";
import {ITeeRegistry} from "@core/interfaces/ITeeRegistry.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {LmsSignatureLib} from "@core/lib/LmsSignatureLib.sol";

using LibCborElement for CborElement;

interface INitroValidator {
  struct Ptrs {
    CborElement moduleID;
    uint64 timestamp;
    CborElement digest;
    CborElement[] pcrs;
    CborElement cert;
    CborElement[] cabundle;
    CborElement publicKey;
    CborElement userData;
    CborElement nonce;
  }

  function certManager() external view returns (ICertManager);

  function validateAttestation(bytes memory attestationTbs, bytes memory signature) external returns (Ptrs memory);

  function verifyAttestationHash(bytes calldata attestationTbs) external returns (bytes32 attestationTbsKeccak);

  function verifyAttestationSignature(bytes32 attestationTbsKeccak, bytes calldata signature, bytes32 leafCertHash)
    external;
}

library TEERegistrationLib {
  bytes12 internal constant ATTESTATION_USER_DATA_DOMAIN = bytes12("oxide-tee/v2");

  bytes32 internal constant DEBUG_MODE_PCR0_HASH = 0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293;

  uint8 internal constant ENCLAVE_KEY_ALG_LMS_SHA256_M24_H20_W4 = 6;

  uint256 internal constant SECP256K1_KEY_LENGTH = 64;

  uint256 internal constant HPKE_P256_KEY_LENGTH = 64;

  event TEECACertVerified(bytes32 indexed certHash, bytes32 indexed parentCertHash);
  event TEEClientCertVerified(bytes32 indexed certHash, bytes32 indexed parentCertHash);
  event TEEAttestationHashStaged(bytes32 indexed attestationTbsKeccak);
  event TEEAttestationSigVerified(bytes32 indexed attestationTbsKeccak, bytes32 indexed leafCertHash);

  function validatePcr0Hash(bytes32 _pcr0Hash) internal pure {
    require(_pcr0Hash != bytes32(0), Errors.TEERegistration__ZeroTEEPcr0Hash());
    require(_pcr0Hash != DEBUG_MODE_PCR0_HASH, Errors.TEERegistration__DebugModeTEEPcr0Hash());
  }

  function verifyCACert(ICertManager _certManager, bytes calldata _cert, bytes32 _parentCertHash)
    internal
    returns (bytes32 certHash)
  {
    certHash = _certManager.verifyCACert(_cert, _parentCertHash);
    emit TEECACertVerified(certHash, _parentCertHash);
  }

  function verifyClientCert(ICertManager _certManager, bytes calldata _cert, bytes32 _parentCertHash)
    internal
    returns (bytes32 certHash)
  {
    _certManager.verifyClientCert(_cert, _parentCertHash);
    certHash = keccak256(_cert);
    emit TEEClientCertVerified(certHash, _parentCertHash);
  }

  function verifyAttestationHash(INitroValidator _validator, bytes calldata _attestationTbs)
    internal
    returns (bytes32 attestationTbsKeccak)
  {
    attestationTbsKeccak = _validator.verifyAttestationHash(_attestationTbs);
    emit TEEAttestationHashStaged(attestationTbsKeccak);
  }

  function verifyAttestationSig(
    INitroValidator _validator,
    bytes32 _attestationTbsKeccak,
    bytes calldata _signature,
    bytes32 _leafCertHash
  ) internal {
    _validator.verifyAttestationSignature(_attestationTbsKeccak, _signature, _leafCertHash);
    emit TEEAttestationSigVerified(_attestationTbsKeccak, _leafCertHash);
  }

  function validateAttestation(
    INitroValidator _validator,
    uint256 _maxAttestationAge,
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    ITeeRegistry.EnclaveKey[] calldata _keys
  ) internal returns (bytes32 pcr0Hash) {
    validateKeys(_keys);
    INitroValidator.Ptrs memory ptrs = _validator.validateAttestation(_attestationTbs, _signature);
    pcr0Hash = _getPcr0HashFromAttestation(_attestationTbs, ptrs);
    _validateFreshness(ptrs, _maxAttestationAge);
    _validateUserData(_attestationTbs, ptrs, userDataDigest(_keys));
  }

  function validateKeys(ITeeRegistry.EnclaveKey[] calldata _keys) internal pure {
    require(_keys.length == OxideConstants.ENCLAVE_KEY_ROLE_COUNT, Errors.TEERegistration__InvalidKeyList());
    for (uint256 i = 0; i < _keys.length; i++) {
      require(_keys[i].role == i + 1, Errors.TEERegistration__InvalidKeyList());
      _validateKey(_keys[i]);
    }
  }

  function teeId(ITeeRegistry.EnclaveKey calldata _l1SigningKey) internal pure returns (bytes32) {
    return teeIdOfKey(_l1SigningKey.key);
  }

  function teeIdOfKey(bytes memory _l1SigningKey) internal pure returns (bytes32) {
    address tee = address(uint160(uint256(keccak256(_l1SigningKey))));
    require(tee != address(0), Errors.TEERegistration__ZeroTEE());
    return bytes32(uint256(uint160(tee)));
  }

  function userDataDigest(ITeeRegistry.EnclaveKey[] calldata _keys) internal pure returns (bytes32) {
    bytes memory packed = abi.encodePacked(ATTESTATION_USER_DATA_DOMAIN);
    for (uint256 i = 0; i < _keys.length; i++) {
      packed = abi.encodePacked(packed, _keys[i].role, _keys[i].algorithm, uint16(_keys[i].key.length), _keys[i].key);
    }
    return sha256(packed);
  }

  function _validateKey(ITeeRegistry.EnclaveKey calldata _key) private pure {
    if (_key.role == OxideConstants.ENCLAVE_KEY_ROLE_ENCRYPTION) {
      require(
        _key.algorithm == OxideConstants.ENCLAVE_KEY_ALG_HPKE_P256_SHA256_AES128GCM,
        Errors.TEERegistration__UnsupportedKeyAlgorithm(_key.role, _key.algorithm)
      );
      require(_key.key.length == HPKE_P256_KEY_LENGTH, Errors.TEERegistration__InvalidKeyLength(_key.role));
      return;
    }
    if (_key.role == OxideConstants.ENCLAVE_KEY_ROLE_L1_SIGNING) {
      require(
        _key.algorithm == ENCLAVE_KEY_ALG_LMS_SHA256_M24_H20_W4,
        Errors.TEERegistration__UnsupportedKeyAlgorithm(_key.role, _key.algorithm)
      );
      require(_key.key.length == LmsSignatureLib.PUBLIC_KEY_LENGTH, Errors.TEERegistration__InvalidKeyLength(_key.role));
      LmsSignatureLib.parsePublicKey(_key.key);
      return;
    }
    require(
      _key.algorithm == OxideConstants.ENCLAVE_KEY_ALG_SECP256K1_ECDSA,
      Errors.TEERegistration__UnsupportedKeyAlgorithm(_key.role, _key.algorithm)
    );
    require(_key.key.length == SECP256K1_KEY_LENGTH, Errors.TEERegistration__InvalidKeyLength(_key.role));
    require(
      isOnCurveSecp256k1(bytes32(_key.key[0:32]), bytes32(_key.key[32:64])), Errors.TEERegistration__OffCurveTEEPubKey()
    );
  }

  uint256 internal constant SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f;

  function isOnCurveSecp256k1(bytes32 _x, bytes32 _y) internal pure returns (bool) {
    uint256 x = uint256(_x);
    uint256 y = uint256(_y);
    if (x >= SECP256K1_P || y >= SECP256K1_P) {
      return false;
    }

    if (x == 0 && y == 0) {
      return false;
    }
    uint256 lhs = mulmod(y, y, SECP256K1_P);
    uint256 rhs = addmod(mulmod(x, mulmod(x, x, SECP256K1_P), SECP256K1_P), 7, SECP256K1_P);
    return lhs == rhs;
  }

  function _getPcr0HashFromAttestation(bytes calldata _attestationTbs, INitroValidator.Ptrs memory _ptrs)
    private
    pure
    returns (bytes32 pcr0Hash)
  {
    if (_ptrs.pcrs.length == 0 || _ptrs.pcrs[0].length() == 0) {
      revert Errors.TEERegistration__MissingTEEPcr0();
    }

    pcr0Hash = keccak256(sliceCalldata(_attestationTbs, _ptrs.pcrs[0].start(), _ptrs.pcrs[0].length()));
  }

  function _validateFreshness(INitroValidator.Ptrs memory _ptrs, uint256 _maxAge) private view {
    require(_ptrs.timestamp + _maxAge * 1000 >= block.timestamp * 1000, Errors.TEERegistration__StaleTEEAttestation());
  }

  function _validateUserData(bytes calldata _attestationTbs, INitroValidator.Ptrs memory _ptrs, bytes32 _expected)
    private
    pure
  {
    if (_ptrs.userData.isNull() || _ptrs.userData.length() != 32) {
      revert Errors.TEERegistration__InvalidTEERegistrationUserData();
    }

    bytes memory actualUserDataBytes = sliceCalldata(_attestationTbs, _ptrs.userData.start(), 32);
    bytes32 actualUserData = bytes32(actualUserDataBytes);
    require(actualUserData == _expected, Errors.TEERegistration__InvalidTEERegistrationUserData());
  }

  function sliceCalldata(bytes calldata _data, uint256 _start, uint256 _length) internal pure returns (bytes memory) {
    return _data[_start:_start + _length];
  }
}
