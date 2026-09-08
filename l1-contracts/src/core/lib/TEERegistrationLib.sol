// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {CborElement, LibCborElement} from "@nitro-validator/CborDecode.sol";
import {Errors} from "@core/lib/Errors.sol";

using LibCborElement for CborElement;

/// @title INitroValidator
/// @notice The part of the Nitro attestation validator the portal calls.
interface INitroValidator {
  /// @notice Offsets of the fields of a parsed attestation document within the bytes it was parsed from.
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

  /// @notice Parse an attestation document, verify its certificate chain and its COSE-Sign1 signature.
  /// @param attestationTbs COSE-Sign1 to-be-signed bytes of the attestation.
  /// @param signature Signature over those bytes.
  /// @return Field offsets within `attestationTbs`.
  function validateAttestation(bytes memory attestationTbs, bytes memory signature) external returns (Ptrs memory);

  /// @notice Hash the attestation body ahead of time and cache the result.
  /// @param attestationTbs COSE-Sign1 to-be-signed bytes of the attestation.
  /// @return attestationTbsKeccak Key the cached hash is stored under.
  function verifyAttestationHash(bytes calldata attestationTbs) external returns (bytes32 attestationTbsKeccak);

  /// @notice Verify the attestation signature against a previously cached hash.
  /// @param attestationTbsKeccak Key returned by `verifyAttestationHash`.
  /// @param signature COSE-Sign1 signature over the attestation body.
  /// @param leafCertHash `keccak256` of the enclave certificate that signed it.
  function verifyAttestationSignature(bytes32 attestationTbsKeccak, bytes calldata signature, bytes32 leafCertHash)
    external;
}

/**
 * @title TEERegistrationLib
 * @notice The TEE registration pipeline behind `OxidePortal`: attestation checks, the allow-list of enclave
 *         images, certificate staging, and the record that a given enclave key may sign for the portal.
 * @dev The portal owns the storage and the immutables; this library is handed storage references and a context
 *      struct. Events declared here are emitted at the portal's address, since the calls are internal.
 */
library TEERegistrationLib {
  /// @notice Domain prefix hashed into the attestation's `user_data`. Must match the enclave's own constant.
  bytes12 internal constant ATTESTATION_USER_DATA_DOMAIN = bytes12("oxide-tee/v1");

  /// @notice `keccak256` of 48 zero bytes: the PCR0 every Nitro enclave reports in debug mode.
  /// @dev Approving it would trust any debug-mode enclave running any code, so approval rejects it outright.
  bytes32 internal constant DEBUG_MODE_PCR0_HASH = 0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293;

  /**
   * @notice The enclave's public keys, as committed to by the attestation's `user_data`.
   * @dev `pubKeyX/Y` is the secp256k1 signing key. It is mirrored to L2, it derives the enclave's L1 address, and
   *      it is what note, withdrawal and withdrawal-finalisation signatures verify against. `encPubKeyX/Y` is the
   *      P-256 HPKE key, kept as affine coordinates; its wire form is the 65-byte SEC1 encoding `0x04 || X || Y`.
   */
  struct TEEKeys {
    bytes32 pubKeyX;
    bytes32 pubKeyY;
    bytes32 encPubKeyX;
    bytes32 encPubKeyY;
  }

  /// @notice What the portal stores about a registered TEE, keyed by its derived address.
  /// @dev `pcr0Hash` doubles as the registered flag: zero means never registered.
  struct TEEBinding {
    bytes32 pcr0Hash;
    TEEKeys keys;
  }

  /// @notice What the library needs from the portal to check an attestation and mirror the registration to L2.
  struct PortalContext {
    INitroValidator validator;
    IInbox inbox;
    bytes32 l2Portal;
    uint256 rollupVersion;
    bytes32 constantSecretHash;
    uint256 maxAttestationAge;
  }

  /// @notice Preimage fields of the `user_data` commitment.
  /// @dev Deployment details are absent because they are compiled into the enclave image and so covered by PCR0.
  ///      The enclave's L1 address is absent because it is derived from `pubKeyX/Y`.
  struct UserDataBinding {
    bytes32 pubKeyX;
    bytes32 pubKeyY;
    bytes32 encPubKeyX;
    bytes32 encPubKeyY;
  }

  /// @notice Emitted when a TEE is registered.
  /// @param tee Address derived from the enclave's signing key.
  /// @param pubKeyX X coordinate of the signing key.
  /// @param pubKeyY Y coordinate of the signing key.
  /// @param encPubKeyX X coordinate of the HPKE key.
  /// @param encPubKeyY Y coordinate of the HPKE key.
  /// @param messageKey Inbox key of the L2 message mirroring the registration.
  /// @param index Leaf index of that message.
  event TEEAdded(
    address indexed tee,
    bytes32 pubKeyX,
    bytes32 pubKeyY,
    bytes32 encPubKeyX,
    bytes32 encPubKeyY,
    bytes32 messageKey,
    uint256 index
  );

  /// @notice Emitted when an enclave image is added to the allow-list.
  /// @param pcr0Hash `keccak256` of the image's PCR0 bytes.
  event TEEPcr0Approved(bytes32 indexed pcr0Hash);

  /// @notice Emitted when a CA certificate is staged.
  /// @param certHash `keccak256` of the certificate.
  /// @param parentCertHash `keccak256` of its issuer.
  event TEECACertVerified(bytes32 indexed certHash, bytes32 indexed parentCertHash);

  /// @notice Emitted when an enclave certificate is staged.
  /// @param certHash `keccak256` of the certificate.
  /// @param parentCertHash `keccak256` of its issuer.
  event TEEClientCertVerified(bytes32 indexed certHash, bytes32 indexed parentCertHash);

  /// @notice Emitted when an attestation body hash is staged.
  /// @param attestationTbsKeccak Key the hash is cached under.
  event TEEAttestationHashStaged(bytes32 indexed attestationTbsKeccak);

  /// @notice Emitted when a staged attestation signature is verified.
  /// @param attestationTbsKeccak Key of the staged hash.
  /// @param leafCertHash `keccak256` of the certificate whose key verified it.
  event TEEAttestationSigVerified(bytes32 indexed attestationTbsKeccak, bytes32 indexed leafCertHash);

  /// @notice Add an enclave image to the allow-list.
  /// @dev Append-only, and the debug-mode measurement is refused.
  /// @param _approvedPcr0 The portal's allow-list.
  /// @param _pcr0Hash `keccak256` of the image's PCR0 bytes.
  function approvePcr0(mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0, bytes32 _pcr0Hash) internal {
    require(_pcr0Hash != bytes32(0), Errors.TEERegistration__ZeroTEEPcr0Hash());
    require(_pcr0Hash != DEBUG_MODE_PCR0_HASH, Errors.TEERegistration__DebugModeTEEPcr0Hash());
    _approvedPcr0[_pcr0Hash] = true;
    emit TEEPcr0Approved(_pcr0Hash);
  }

  /// @notice Verify one CA certificate and cache the result in the cert manager.
  /// @param _certManager Cache of verified certificates.
  /// @param _cert DER-encoded certificate.
  /// @param _parentCertHash `keccak256` of its issuer, or zero for the AWS Nitro root.
  /// @return certHash `keccak256` of `_cert`.
  function verifyCACert(ICertManager _certManager, bytes calldata _cert, bytes32 _parentCertHash)
    internal
    returns (bytes32 certHash)
  {
    certHash = _certManager.verifyCACert(_cert, _parentCertHash);
    emit TEECACertVerified(certHash, _parentCertHash);
  }

  /**
   * @notice Verify the enclave's own certificate and cache the result.
   * @dev `NitroValidator.verifyCertBundle` ends by verifying this certificate, a P-384 verify worth roughly 9M
   *      gas. Caching it lets that walk short-circuit, leaving `registerTee` paying only for the COSE signature.
   *      Every intermediate below it must already be staged via `verifyCACert`, or the cert manager reverts.
   * @param _certManager Cache of verified certificates.
   * @param _cert DER-encoded enclave certificate.
   * @param _parentCertHash `keccak256` of the last cabundle entry, the certificate that issued it.
   * @return certHash `keccak256` of `_cert`.
   */
  function verifyClientCert(ICertManager _certManager, bytes calldata _cert, bytes32 _parentCertHash)
    internal
    returns (bytes32 certHash)
  {
    _certManager.verifyClientCert(_cert, _parentCertHash);
    certHash = keccak256(_cert);
    emit TEEClientCertVerified(certHash, _parentCertHash);
  }

  /// @notice Hash the attestation body ahead of time.
  /// @param _validator Attestation validator.
  /// @param _attestationTbs COSE-Sign1 to-be-signed bytes.
  /// @return attestationTbsKeccak Key the cached hash is stored under.
  function verifyAttestationHash(INitroValidator _validator, bytes calldata _attestationTbs)
    internal
    returns (bytes32 attestationTbsKeccak)
  {
    attestationTbsKeccak = _validator.verifyAttestationHash(_attestationTbs);
    emit TEEAttestationHashStaged(attestationTbsKeccak);
  }

  /// @notice Verify the attestation signature against the hash staged earlier.
  /// @param _validator Attestation validator.
  /// @param _attestationTbsKeccak Key returned by `verifyAttestationHash`.
  /// @param _signature COSE-Sign1 signature over the attestation body.
  /// @param _leafCertHash `keccak256` of the enclave certificate.
  function verifyAttestationSig(
    INitroValidator _validator,
    bytes32 _attestationTbsKeccak,
    bytes calldata _signature,
    bytes32 _leafCertHash
  ) internal {
    _validator.verifyAttestationSignature(_attestationTbsKeccak, _signature, _leafCertHash);
    emit TEEAttestationSigVerified(_attestationTbsKeccak, _leafCertHash);
  }

  /**
   * @notice Check an attestation, record the enclave's keys, and mirror the registration to L2.
   * @dev The enclave's L1 identity is `keccak256(pubKeyX || pubKeyY)`, derived here rather than supplied, which
   *      keeps it out of the `user_data` preimage and matches the identity that `ecrecover` yields from a
   *      withdrawal signature.
   * @param _attestationTbs COSE-Sign1 to-be-signed bytes of the attestation.
   * @param _signature Signature over those bytes.
   * @param _approvedPcr0 The portal's allow-list of enclave images.
   * @param _bindings The portal's registered TEEs.
   * @param _ctx Portal context needed to validate and to send the L2 message.
   * @param _keys The enclave's public keys.
   * @return tee Derived address of the enclave.
   * @return key Inbox key of the L2 message.
   * @return index Leaf index of that message.
   */
  function registerTee(
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0,
    mapping(address tee => TEEBinding binding) storage _bindings,
    PortalContext memory _ctx,
    TEEKeys memory _keys
  ) internal returns (address tee, bytes32 key, uint256 index) {
    require(isOnCurveSecp256k1(_keys.pubKeyX, _keys.pubKeyY), Errors.TEERegistration__OffCurveTEEPubKey());
    tee = address(uint160(uint256(keccak256(abi.encodePacked(_keys.pubKeyX, _keys.pubKeyY)))));
    bytes32 pcr0Hash = _validateAttestation(_attestationTbs, _signature, _approvedPcr0, _ctx, _keys);
    (key, index) = _recordBinding(_bindings, _ctx, tee, _keys, pcr0Hash);
  }

  /// @dev Attestation half of `registerTee`, split out so via_ir need not hold both sets of locals at once.
  function _validateAttestation(
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0,
    PortalContext memory _ctx,
    TEEKeys memory _keys
  ) private returns (bytes32 pcr0Hash) {
    INitroValidator.Ptrs memory ptrs = _ctx.validator.validateAttestation(_attestationTbs, _signature);
    pcr0Hash = validatePcr0(_attestationTbs, ptrs, _approvedPcr0, _ctx.maxAttestationAge);
    validateUserData(
      _attestationTbs,
      ptrs,
      UserDataBinding({
        pubKeyX: _keys.pubKeyX, pubKeyY: _keys.pubKeyY, encPubKeyX: _keys.encPubKeyX, encPubKeyY: _keys.encPubKeyY
      })
    );
  }

  /// @dev Storage half of `registerTee`. An address registers once.
  function _recordBinding(
    mapping(address tee => TEEBinding binding) storage _bindings,
    PortalContext memory _ctx,
    address _tee,
    TEEKeys memory _keys,
    bytes32 _pcr0Hash
  ) private returns (bytes32 key, uint256 index) {
    require(_tee != address(0), Errors.TEERegistration__ZeroTEE());
    require(_bindings[_tee].pcr0Hash == bytes32(0), Errors.TEERegistration__AlreadyRegistered());
    _bindings[_tee] = TEEBinding({pcr0Hash: _pcr0Hash, keys: _keys});

    // L2 only needs the signing key; it derives the same identity from it when it has to.
    bytes32 contentHash =
      Hash.sha256ToField(abi.encodeWithSignature("register_signer(bytes32,bytes32)", _keys.pubKeyX, _keys.pubKeyY));

    (key, index) = _ctx.inbox
      .sendL2Message(
        DataStructures.L2Actor({actor: _ctx.l2Portal, version: _ctx.rollupVersion}),
        contentHash,
        _ctx.constantSecretHash
      );

    emit TEEAdded(_tee, _keys.pubKeyX, _keys.pubKeyY, _keys.encPubKeyX, _keys.encPubKeyY, key, index);
  }

  /// @notice Field prime of secp256k1.
  uint256 internal constant SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f;

  /// @notice Whether `(x, y)` is a point on secp256k1, i.e. `y^2 = x^3 + 7 (mod p)` with both coordinates below p.
  /// @dev The L2 circuit's `k1_verify` assumes this, so registration is where it gets checked.
  /// @param _x X coordinate.
  /// @param _y Y coordinate.
  /// @return True if the point is on the curve.
  function isOnCurveSecp256k1(bytes32 _x, bytes32 _y) internal pure returns (bool) {
    uint256 x = uint256(_x);
    uint256 y = uint256(_y);
    if (x >= SECP256K1_P || y >= SECP256K1_P) {
      return false;
    }
    // (0, 0) stands for the point at infinity and is not a usable public key.
    if (x == 0 && y == 0) {
      return false;
    }
    uint256 lhs = mulmod(y, y, SECP256K1_P);
    uint256 rhs = addmod(mulmod(x, mulmod(x, x, SECP256K1_P), SECP256K1_P), 7, SECP256K1_P);
    return lhs == rhs;
  }

  /// @notice Require the attestation to report an approved measurement, recently enough.
  /// @dev Nitro timestamps are milliseconds, which is what the comparison scales the other two operands to.
  /// @param _attestationTbs COSE-Sign1 to-be-signed bytes of the attestation.
  /// @param _ptrs Field offsets within those bytes.
  /// @param _approvedPcr0 The portal's allow-list of enclave images.
  /// @param _maxAge Oldest attestation accepted, in seconds.
  /// @return pcr0Hash `keccak256` of the reported PCR0 bytes.
  function validatePcr0(
    bytes calldata _attestationTbs,
    INitroValidator.Ptrs memory _ptrs,
    mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0,
    uint256 _maxAge
  ) internal view returns (bytes32 pcr0Hash) {
    if (_ptrs.pcrs.length == 0 || _ptrs.pcrs[0].length() == 0) {
      revert Errors.TEERegistration__MissingTEEPcr0();
    }

    pcr0Hash = keccak256(sliceCalldata(_attestationTbs, _ptrs.pcrs[0].start(), _ptrs.pcrs[0].length()));
    require(_approvedPcr0[pcr0Hash], Errors.TEERegistration__UnapprovedTEEPcr0(pcr0Hash));
    require(_ptrs.timestamp + _maxAge * 1000 >= block.timestamp * 1000, Errors.TEERegistration__StaleTEEAttestation());
  }

  /**
   * @notice Require the attestation's `user_data` to commit to the keys being registered.
   * @dev The preimage is 140 bytes: `domain (12) || pubKeyX (32) || pubKeyY (32) || encPubKeyX (32) ||
   *      encPubKeyY (32)`. This is the only thing tying an enclave's keys to its measurement.
   * @param _attestationTbs COSE-Sign1 to-be-signed bytes of the attestation.
   * @param _ptrs Field offsets within those bytes.
   * @param _binding Keys the caller claims the attestation commits to.
   */
  function validateUserData(
    bytes calldata _attestationTbs,
    INitroValidator.Ptrs memory _ptrs,
    UserDataBinding memory _binding
  ) internal pure {
    if (_ptrs.userData.isNull() || _ptrs.userData.length() != 32) {
      revert Errors.TEERegistration__InvalidTEERegistrationUserData();
    }

    bytes32 expectedUserData = _userDataDigest(_binding);
    bytes memory actualUserDataBytes = sliceCalldata(_attestationTbs, _ptrs.userData.start(), 32);
    bytes32 actualUserData = bytes32(actualUserDataBytes);
    require(actualUserData == expectedUserData, Errors.TEERegistration__InvalidTEERegistrationUserData());
  }

  /// @dev SHA-256 of the `user_data` preimage.
  function _userDataDigest(UserDataBinding memory _binding) private pure returns (bytes32) {
    return sha256(
      abi.encodePacked(
        ATTESTATION_USER_DATA_DOMAIN, _binding.pubKeyX, _binding.pubKeyY, _binding.encPubKeyX, _binding.encPubKeyY
      )
    );
  }

  /// @dev Slices calldata. The submodule's `LibBytes.slice` takes `bytes memory` and so copies first.
  function sliceCalldata(bytes calldata _data, uint256 _start, uint256 _length) internal pure returns (bytes memory) {
    return _data[_start:_start + _length];
  }
}
