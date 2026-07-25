// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {CborElement, LibCborElement} from "@nitro-validator/CborDecode.sol";
import {Errors} from "@core/lib/Errors.sol";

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

  function validateAttestation(bytes memory attestationTbs, bytes memory signature) external returns (Ptrs memory);

  /// @notice Pre-stage SHA-384(attestationTbs). Returns `keccak256(attestationTbs)`, the key used
  ///         by `verifyAttestationSignature` to pick the staged hash.
  function verifyAttestationHash(bytes calldata attestationTbs) external returns (bytes32 attestationTbsKeccak);

  /// @notice Pre-stage the COSE-Sign1 signature verify against the hash staged by `verifyAttestationHash`.
  function verifyAttestationSignature(bytes32 attestationTbsKeccak, bytes calldata signature, bytes32 leafCertHash)
    external;
}

/**
 * @title TEERegistrationLib
 * @notice The TEE registration pipeline the portal delegates to — Nitro attestation verification, PCR0 allow-list
 *         maintenance, cert staging, and the storage write plus L2 mirror message that records a binding.
 * @dev The portal owns the storage and immutables; this lib takes them as storage refs and args. Events raised here
 *      are emitted from the portal's address, so that is what indexers see.
 */
library TEERegistrationLib {
  /// @notice Domain prefix bound into the Nitro `user_data` SHA-256 preimage. Must match the
  ///         enclave-side `ATTESTATION_USER_DATA_DOMAIN`.
  bytes12 internal constant ATTESTATION_USER_DATA_DOMAIN = bytes12("oxide-tee/v1");

  /// @notice `keccak256` of 48 zero bytes, the PCR0 every Nitro enclave reports when booted in debug mode. Approving
  ///         it would trust any debug-mode enclave running any code, bypassing the measurement chain entirely.
  bytes32 internal constant DEBUG_MODE_PCR0_HASH = 0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293;

  /// @notice Caller-supplied keys committed inside the Nitro `user_data`: the enclave's secp256k1 signing key and
  ///         the affine coordinates of its P-256 HPKE encryption key.
  struct TEEKeys {
    bytes32 pubKeyX;
    bytes32 pubKeyY;
    bytes32 encPubKeyX;
    bytes32 encPubKeyY;
  }

  /// @notice Keyed by the TEE's eth address. `pcr0Hash` records which approved measurement attested this TEE and
  ///         doubles as the registered flag — zero means never registered.
  struct TEEBinding {
    bytes32 pcr0Hash;
    TEEKeys keys;
  }

  /// @notice Per-portal context the lib needs to validate an attestation + send the L2 mirror
  ///         message. Bundled into a struct to keep arg counts sane for `registerTee`.
  struct PortalContext {
    INitroValidator validator;
    IInbox inbox;
    bytes32 l2Portal;
    uint256 rollupVersion;
    bytes32 constantSecretHash;
    uint256 maxAttestationAge;
  }

  /// @notice Inputs to the Nitro `user_data` SHA-256 commitment. See `validateUserData`.
  struct UserDataBinding {
    bytes32 pubKeyX;
    bytes32 pubKeyY;
    bytes32 encPubKeyX;
    bytes32 encPubKeyY;
  }

  event TEEAdded(
    address indexed tee,
    bytes32 pubKeyX,
    bytes32 pubKeyY,
    bytes32 encPubKeyX,
    bytes32 encPubKeyY,
    bytes32 messageKey,
    uint256 index
  );
  event TEEPcr0Approved(bytes32 indexed pcr0Hash);
  event TEECACertVerified(bytes32 indexed certHash, bytes32 indexed parentCertHash);
  event TEEClientCertVerified(bytes32 indexed certHash, bytes32 indexed parentCertHash);
  event TEEAttestationHashStaged(bytes32 indexed attestationTbsKeccak);
  event TEEAttestationSigVerified(bytes32 indexed attestationTbsKeccak, bytes32 indexed leafCertHash);

  function approvePcr0(mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0, bytes32 _pcr0Hash) internal {
    require(_pcr0Hash != bytes32(0), Errors.TEERegistration__ZeroTEEPcr0Hash());
    require(_pcr0Hash != DEBUG_MODE_PCR0_HASH, Errors.TEERegistration__DebugModeTEEPcr0Hash());
    _approvedPcr0[_pcr0Hash] = true;
    emit TEEPcr0Approved(_pcr0Hash);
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

  /**
   * @notice Verify the attestation, record the TEE binding and mirror it to L2. The portal's `registerTee` is a thin
   *         wrapper around this.
   * @dev The eth address keying the binding is `keccak(pubKeyX || pubKeyY)`, matching the identity L1 withdrawal
   *      signatures recover to. The caller therefore does not supply one.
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

  /// @dev The attestation half of `registerTee`. Split out so via_ir doesn't have to keep the
  ///      registration locals + validation locals live in the same stack frame.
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

  /// @dev Records the binding in storage, sends the L2 mirror message, emits `TEEAdded`.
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

    // L2 works off the raw pubkey rather than the eth address, so that is what the mirror message carries.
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

  uint256 internal constant SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f;

  /// @notice Check that `(x, y)` lies on the secp256k1 curve `y^2 = x^3 + 7 (mod p)`, with both coordinates < p.
  ///         The L2 circuit's `k1_verify` assumes this invariant, so registration is where it gets enforced.
  function isOnCurveSecp256k1(bytes32 _x, bytes32 _y) internal pure returns (bool) {
    uint256 x = uint256(_x);
    uint256 y = uint256(_y);
    if (x >= SECP256K1_P || y >= SECP256K1_P) {
      return false;
    }
    // Point at infinity is not a meaningful pubkey.
    if (x == 0 && y == 0) {
      return false;
    }
    uint256 lhs = mulmod(y, y, SECP256K1_P);
    uint256 rhs = addmod(mulmod(x, mulmod(x, x, SECP256K1_P), SECP256K1_P), 7, SECP256K1_P);
    return lhs == rhs;
  }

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
   * @notice Recompute the Nitro `user_data` SHA-256 commitment and compare it to the one in the attestation document.
   * @dev The preimage is the 140-byte layout the enclave hashes:
   *
   *        domain (12) || pubKeyX (32) || pubKeyY (32) || encPubKeyX (32) || encPubKeyY (32)
   *
   *      Deployment context (portal, chainId, l2Portal, rollupVersion) is hard-coded into the enclave image, so the
   *      approved PCR0 already pins it and it is left out of this commitment.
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

  function _userDataDigest(UserDataBinding memory _binding) private pure returns (bytes32) {
    return sha256(
      abi.encodePacked(
        ATTESTATION_USER_DATA_DOMAIN, _binding.pubKeyX, _binding.pubKeyY, _binding.encPubKeyX, _binding.encPubKeyY
      )
    );
  }

  /// @dev `LibBytes.slice` operates on `bytes memory` and forces a copy; slicing calldata directly avoids the alloc.
  function sliceCalldata(bytes calldata _data, uint256 _start, uint256 _length) internal pure returns (bytes memory) {
    return _data[_start:_start + _length];
  }
}
