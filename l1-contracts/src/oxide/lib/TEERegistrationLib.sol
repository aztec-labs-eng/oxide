// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {CborElement, LibCborElement} from "@nitro-validator/CborDecode.sol";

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

  /// @notice Pre-stage the COSE-Sign1 signature verify, using the SHA-384 hash that was staged in
  ///         a prior `verifyAttestationHash` tx. See `verifyTeeAttestationSig` on TEEPortal.
  function verifyAttestationSignature(bytes32 attestationTbsKeccak, bytes calldata signature, bytes32 leafCertHash)
    external;
}

/**
 * @title TEERegistrationLib
 * @notice Encapsulates the entire TEE registration pipeline used by the Oxide TEEPortal — Nitro
 *         attestation parsing/verification, PCR0 allow-list maintenance, CA cert staging, and the
 *         storage write + L2 mirror message that records a binding.
 *
 * @dev The portal owns the storage (`$teeBindings`, `$approvedTeePcr0`) and the immutables
 *      (`INBOX`, `TEE_CERT_MANAGER`, `TEE_NITRO_VALIDATOR`); this lib walks them via storage refs
 *      and arg-passing. Events emitted from internal lib functions are emitted from the *calling*
 *      contract's address (the portal), so the portal's address is what indexers see.
 */
library TEERegistrationLib {
  /// @notice Domain prefix bound into the Nitro `user_data` SHA-256 preimage. Must match the
  ///         enclave-side `ATTESTATION_USER_DATA_DOMAIN`.
  bytes12 internal constant ATTESTATION_USER_DATA_DOMAIN = bytes12("oxide-tee/v1");

  /// @notice `keccak256` of 48 zero bytes, the PCR0 every Nitro enclave reports when booted in
  ///         debug mode. Approving this hash would trust *any* debug-mode enclave
  ///         running *any* code, fully bypassing the measurement chain. Approval refuses it.
  bytes32 internal constant DEBUG_MODE_PCR0_HASH = 0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293;

  /// @notice Caller-supplied keys committed inside the Nitro `user_data`. `pubKeyX/Y` is the
  ///         enclave's secp256k1 signing pubkey — bound in `user_data`, mirrored to L2 by
  ///         `registerTee`, and used both to derive the L1 storage key (`address tee`) via keccak
  ///         and as the public key against which note / withdrawal / withdrawal-finalization signatures verify.
  ///         `encPubKeyX/Y` is the enclave's P-256 encryption key, split into its affine
  ///         coordinates so it lives in two `bytes32` slots like the secp256k1 pubkey above; the
  ///         HPKE wire form is the 65-byte uncompressed SEC1 encoding `0x04 || X || Y`.
  struct TEEKeys {
    bytes32 pubKeyX;
    bytes32 pubKeyY;
    bytes32 encPubKeyX;
    bytes32 encPubKeyY;
  }

  /**
   * @notice Binding stored under `mapping(address tee => TEEBinding) $teeBindings`. The eth
   *         address is the storage key. `pcr0Hash` doubles as the registered flag (zero => never
   *         registered) and records which approved measurement attested this TEE.
   */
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

  /// @notice Inputs to the Nitro `user_data` SHA-256 commitment. Deployment-context fields
  ///         (portal, chainId, l2Portal, rollupVersion, etc.) are intentionally absent — those are
  ///         hard-coded into the enclave image, so PCR0 already commits to them. The L1 eth address
  ///         is intentionally absent too: it's a deterministic keccak of `(pubKeyX || pubKeyY)`,
  ///         derived on registration, so binding it separately would be redundant.
  struct UserDataBinding {
    bytes32 pubKeyX;
    bytes32 pubKeyY;
    bytes32 encPubKeyX;
    bytes32 encPubKeyY;
  }

  /// @notice Emitted by `registerTee` and `verifyCACert` / `approvePcr0`. Declared on the lib
  ///         so the registration lifecycle lives in one place; emitted from the calling contract's
  ///         address (i.e. the portal).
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

  /// @notice Raised when the derived TEE eth address is the zero address.
  error ZeroTEE();
  /// @notice Raised when the supplied `(pubKeyX, pubKeyY)` is not on the secp256k1 curve.
  ///         `k1_verify::safe_verify_signature` assumes the registered pubkey is on-curve, so this
  ///         check guards the L2 verification path from undefined ECDSA behaviour against an
  ///         off-curve point.
  error OffCurveTEEPubKey();
  /// @notice Raised when registering a TEE that's already in `$teeBindings`.
  error AlreadyRegistered();
  /// @notice Raised when the owner tries to approve `bytes32(0)`. `pcr0Hash == 0` is the sentinel
  ///         for "no binding" in `$teeBindings`; refusing it on input keeps that meaning intact.
  error ZeroTEEPcr0Hash();
  /// @notice Raised when the owner tries to approve the debug-mode PCR0 hash. A Nitro enclave
  ///         booted in debug mode reports all-zero PCRs in its attestation, so approving the
  ///         `keccak256` of 48 zero bytes would trust any debug-mode enclave on any image;
  ///         fully bypassing the measurement chain.
  error DebugModeTEEPcr0Hash();
  /// @notice Raised when the Nitro attestation does not include PCR0.
  error MissingTEEPcr0();
  /// @notice Raised when the Nitro attestation PCR0 is not approved for registration.
  error UnapprovedTEEPcr0(bytes32 pcr0Hash);
  /// @notice Raised when the Nitro attestation timestamp is too old.
  error StaleTEEAttestation();
  /// @notice Raised when Nitro user_data does not bind this registration request.
  error InvalidTEERegistrationUserData();

  /**
   * @notice Add a Nitro PCR0 measurement to the portal's allow-list and emit the corresponding
   *         event from the portal address. The allow-list is append-only: once a PCR0 is approved,
   *         every TEE bound under it remains active for the lifetime of the portal.
   */
  function approvePcr0(mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0, bytes32 _pcr0Hash) internal {
    require(_pcr0Hash != bytes32(0), ZeroTEEPcr0Hash());
    require(_pcr0Hash != DEBUG_MODE_PCR0_HASH, DebugModeTEEPcr0Hash());
    _approvedPcr0[_pcr0Hash] = true;
    emit TEEPcr0Approved(_pcr0Hash);
  }

  /**
   * @notice Stage Nitro CA certificate verification in a separate transaction and cache the
   *         result inside the cert manager so the eventual `registerTee` stays under block gas.
   */
  function verifyCACert(ICertManager _certManager, bytes calldata _cert, bytes32 _parentCertHash)
    internal
    returns (bytes32 certHash)
  {
    certHash = _certManager.verifyCACert(_cert, _parentCertHash);
    emit TEECACertVerified(certHash, _parentCertHash);
  }

  /**
   * @notice Stage the per-attestation enclave leaf certificate in a separate transaction.
   * @dev `NitroValidator.verifyCertBundle` finishes by calling `verifyClientCert` on the leaf —
   *      a full P-384 ECDSA verify that costs ~9M gas on its own. Pre-staging caches it in the
   *      cert manager so the eventual `registerTee` hits the already-verified short-circuit
   *      inside `_verifyCert` and only pays for the COSE signature verify.
   *
   *      `_parentCertHash` is `keccak256` of the last entry in the attestation cabundle (the
   *      cert that issued the leaf). All cabundle intermediates between root and that issuer
   *      must already be staged via `verifyCACert` calls — otherwise the cert manager will
   *      revert with `parent cert unverified`.
   */
  function verifyClientCert(ICertManager _certManager, bytes calldata _cert, bytes32 _parentCertHash)
    internal
    returns (bytes32 certHash)
  {
    _certManager.verifyClientCert(_cert, _parentCertHash);
    certHash = keccak256(_cert);
    emit TEEClientCertVerified(certHash, _parentCertHash);
  }

  /// @notice Stage 1 of the attestation pre-verify: SHA-384(TBS). See TEEPortal.
  function verifyAttestationHash(INitroValidator _validator, bytes calldata _attestationTbs)
    internal
    returns (bytes32 attestationTbsKeccak)
  {
    attestationTbsKeccak = _validator.verifyAttestationHash(_attestationTbs);
    emit TEEAttestationHashStaged(attestationTbsKeccak);
  }

  /// @notice Stage 2 of the attestation pre-verify: ECDSA against the staged hash. See TEEPortal.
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
   * @notice Run the full attestation pipeline + record the TEE binding + send the L2 mirror
   *         message + emit `TEEAdded`. The portal's `registerTee` is a thin wrapper around this.
   * @dev The L1 storage key for the binding is derived from `_keys.pubKeyX/Y` via keccak, so the
   *      caller does NOT supply an eth address. This keeps the attestation user_data preimage
   *      smaller and matches the secp256k1-recover identity used by L1 withdrawal signatures.
   */
  function registerTee(
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0,
    mapping(address tee => TEEBinding binding) storage _bindings,
    PortalContext memory _ctx,
    TEEKeys memory _keys
  ) internal returns (address tee, bytes32 key, uint256 index) {
    require(isOnCurveSecp256k1(_keys.pubKeyX, _keys.pubKeyY), OffCurveTEEPubKey());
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
    require(_tee != address(0), ZeroTEE());
    require(_bindings[_tee].pcr0Hash == bytes32(0), AlreadyRegistered());
    _bindings[_tee] = TEEBinding({pcr0Hash: _pcr0Hash, keys: _keys});

    // L2 mirror message commits the secp256k1 pubkey (`pubKeyX/Y`) — same fields user_data binds.
    // L2 doesn't need the eth address; it derives the same identity from the pubkey when needed.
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

  /// @notice secp256k1 prime: 2**256 - 2**32 - 2**9 - 2**8 - 2**7 - 2**6 - 2**4 - 1.
  uint256 internal constant SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f;

  /**
   * @notice Check that `(x, y)` lies on the secp256k1 curve `y^2 = x^3 + 7 (mod p)`, with both
   *         coordinates < p. The on-curve invariant is what `k1_verify` relies on inside the L2
   *         circuit, so registration is the right place to enforce it.
   */
  function isOnCurveSecp256k1(bytes32 _x, bytes32 _y) internal pure returns (bool) {
    uint256 x = uint256(_x);
    uint256 y = uint256(_y);
    if (x >= SECP256K1_P || y >= SECP256K1_P) {
      return false;
    }
    // Excluding the point at infinity (0, 0) keeps the on-curve set free of an element that
    // wouldn't be a meaningful pubkey anyway.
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
      revert MissingTEEPcr0();
    }

    pcr0Hash = keccak256(sliceCalldata(_attestationTbs, _ptrs.pcrs[0].start(), _ptrs.pcrs[0].length()));
    require(_approvedPcr0[pcr0Hash], UnapprovedTEEPcr0(pcr0Hash));
    require(_ptrs.timestamp + _maxAge * 1000 >= block.timestamp * 1000, StaleTEEAttestation());
  }

  /**
   * @notice Recompute the Nitro `user_data` SHA-256 commitment and compare it to the one in the
   *         attestation document.
   * @dev The preimage is exactly the 140-byte layout the enclave hashes:
   *
   *        domain (12) || pubKeyX (32) || pubKeyY (32) || encPubKeyX (32) || encPubKeyY (32)
   *
   *      Deployment-context fields (portal, chainId, l2Portal, rollupVersion, etc.) are NOT bound
   *      here — they're hard-coded into the enclave image, so PCR0 already commits to which
   *      deployment the enclave was built for. Approving a specific PCR0 implicitly fixes the
   *      deployment context. The L1 eth address is intentionally absent: it's a deterministic
   *      keccak of `(pubKeyX || pubKeyY)`, so binding it here would be redundant.
   */
  function validateUserData(
    bytes calldata _attestationTbs,
    INitroValidator.Ptrs memory _ptrs,
    UserDataBinding memory _binding
  ) internal pure {
    if (_ptrs.userData.isNull() || _ptrs.userData.length() != 32) {
      revert InvalidTEERegistrationUserData();
    }

    bytes32 expectedUserData = _userDataDigest(_binding);
    bytes memory actualUserDataBytes = sliceCalldata(_attestationTbs, _ptrs.userData.start(), 32);
    bytes32 actualUserData = bytes32(actualUserDataBytes);
    require(actualUserData == expectedUserData, InvalidTEERegistrationUserData());
  }

  /// @dev Builds the 140-byte preimage and SHA-256s it.
  function _userDataDigest(UserDataBinding memory _binding) private pure returns (bytes32) {
    return sha256(
      abi.encodePacked(
        ATTESTATION_USER_DATA_DOMAIN, _binding.pubKeyX, _binding.pubKeyY, _binding.encPubKeyX, _binding.encPubKeyY
      )
    );
  }

  /// @dev Calldata-bytes slicer. Submodule's `LibBytes.slice` operates on `bytes memory` (forces a
  ///      copy); we only ever slice calldata pointers, so the dedicated helper avoids the alloc.
  function sliceCalldata(bytes calldata _data, uint256 _start, uint256 _length) internal pure returns (bytes memory) {
    return _data[_start:_start + _length];
  }
}
