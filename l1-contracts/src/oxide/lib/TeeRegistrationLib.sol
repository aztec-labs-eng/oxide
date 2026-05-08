// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";

type CborElement is uint256;

interface ICertManager {
  struct VerifiedCert {
    bool ca;
    uint64 notAfter;
    int64 maxPathLen;
    bytes32 subjectHash;
    bytes pubKey;
  }

  function verifyCACert(bytes memory cert, bytes32 parentCertHash) external returns (bytes32);

  function verifyClientCert(bytes memory cert, bytes32 parentCertHash) external returns (VerifiedCert memory);
}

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
}

/**
 * @title TeeRegistrationLib
 * @notice Encapsulates the entire TEE registration pipeline used by the Oxide TEEPortal — Nitro
 *         attestation parsing/verification, PCR0 allow-list maintenance, CA cert staging, and the
 *         storage write + L2 mirror message that records a binding.
 *
 * @dev The portal owns the storage (`$teeBindings`, `$approvedTeePcr0`) and the immutables
 *      (`INBOX`, `TEE_CERT_MANAGER`, `TEE_NITRO_VALIDATOR`); this lib walks them via storage refs
 *      and arg-passing. Events emitted from internal lib functions are emitted from the *calling*
 *      contract's address (the portal), so the portal's address is what indexers see.
 */
library TeeRegistrationLib {
  /// @notice Domain prefix bound into the Nitro `user_data` SHA-256 preimage. Must match the
  ///         enclave-side `ATTESTATION_USER_DATA_DOMAIN`.
  bytes12 internal constant USER_DATA_DOMAIN_PREFIX = bytes12("oxide-tee/v1");

  /// @notice Caller-supplied keys committed inside the Nitro `user_data`. `pubKeyX/Y` is the
  ///         enclave's Grumpkin pubkey — bound in user_data and mirrored to L2 by `registerTee`.
  ///         `x25519PubKey` is the enclave's encryption key. The TEE's L1 eth address (`tee`) is
  ///         tracked separately so it can serve as the registration storage key without being
  ///         duplicated inside the keys struct.
  struct TeeKeys {
    bytes32 pubKeyX;
    bytes32 pubKeyY;
    bytes32 x25519PubKey;
  }

  /**
   * @notice Binding stored under `mapping(address tee => TeeBinding) $teeBindings`. The eth
   *         address is the storage key. `pcr0Hash` doubles as the registered flag (zero => never
   *         registered) and as a live link into `$approvedTeePcr0`: the portal treats a TEE as
   *         disabled the moment its PCR0 leaves the allow-list, without having to walk every
   *         binding when the owner revokes a measurement.
   */
  struct TeeBinding {
    bytes32 pcr0Hash;
    TeeKeys keys;
  }

  /// @notice Per-portal context the lib needs to validate an attestation + send the L2 mirror
  ///         message. Bundled into a struct to keep arg counts sane for `registerTee`.
  struct PortalContext {
    INitroValidator validator;
    IInbox inbox;
    bytes32 l2Bridge;
    uint256 rollupVersion;
    bytes32 constantSecretHash;
    uint256 maxAttestationAge;
  }

  /// @notice Inputs to the Nitro `user_data` SHA-256 commitment. Bridge-context fields
  ///         (portal, chainId, l2Bridge, rollupVersion) are intentionally absent — those are
  ///         compiled into the enclave image, so PCR0 already commits to them. Approving a
  ///         specific PCR0 implicitly fixes which deployment the enclave was built for.
  struct UserDataBinding {
    bytes32 pubKeyX;
    bytes32 pubKeyY;
    address tee;
    bytes32 x25519PubKey;
  }

  /// @notice Emitted by `registerTee` and `verifyCACert` / `setApprovedPcr0`. Declared on the lib
  ///         so the registration lifecycle lives in one place; emitted from the calling contract's
  ///         address (i.e. the portal).
  event TeeAdded(
    address indexed tee, bytes32 pubKeyX, bytes32 pubKeyY, bytes32 x25519PubKey, bytes32 messageKey, uint256 index
  );
  event TeePcr0ApprovalUpdated(bytes32 indexed pcr0Hash, bool approved);
  event TeeCACertVerified(bytes32 indexed certHash, bytes32 indexed parentCertHash);

  /// @notice Raised when the derived TEE eth address is the zero address.
  error ZeroTee();
  /// @notice Raised when registering a TEE that's already in `$teeBindings`.
  error AlreadyRegistered();
  /// @notice Raised when the Nitro attestation does not include PCR0.
  error MissingTeePcr0();
  /// @notice Raised when the Nitro attestation PCR0 is not approved for registration.
  error UnapprovedTeePcr0(bytes32 pcr0Hash);
  /// @notice Raised when the Nitro attestation timestamp is too old.
  error StaleTeeAttestation();
  /// @notice Raised when Nitro user_data does not bind this registration request.
  error InvalidTeeRegistrationUserData();

  /**
   * @notice Toggle a Nitro PCR0 measurement in the portal's allow-list and emit the corresponding
   *         event from the portal address.
   */
  function setApprovedPcr0(
    mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0,
    bytes32 _pcr0Hash,
    bool _approved
  ) internal {
    _approvedPcr0[_pcr0Hash] = _approved;
    emit TeePcr0ApprovalUpdated(_pcr0Hash, _approved);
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
    emit TeeCACertVerified(certHash, _parentCertHash);
  }

  /**
   * @notice Run the full attestation pipeline + record the TEE binding + send the L2 mirror
   *         message + emit `TeeAdded`. The portal's `registerTee` is a thin wrapper around this.
   */
  function registerTee(
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0,
    mapping(address tee => TeeBinding binding) storage _bindings,
    PortalContext memory _ctx,
    address _tee,
    TeeKeys memory _keys
  ) internal returns (bytes32 key, uint256 index) {
    bytes32 pcr0Hash = _validateAttestation(_attestationTbs, _signature, _approvedPcr0, _ctx, _tee, _keys);
    return _recordBinding(_bindings, _ctx, _tee, _keys, pcr0Hash);
  }

  /// @dev The attestation half of `registerTee`. Split out so via_ir doesn't have to keep the
  ///      registration locals + validation locals live in the same stack frame.
  function _validateAttestation(
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0,
    PortalContext memory _ctx,
    address _tee,
    TeeKeys memory _keys
  ) private returns (bytes32 pcr0Hash) {
    INitroValidator.Ptrs memory ptrs = _ctx.validator.validateAttestation(_attestationTbs, _signature);
    pcr0Hash = validatePcr0(_attestationTbs, ptrs, _approvedPcr0, _ctx.maxAttestationAge);
    validateUserData(
      _attestationTbs,
      ptrs,
      UserDataBinding({pubKeyX: _keys.pubKeyX, pubKeyY: _keys.pubKeyY, tee: _tee, x25519PubKey: _keys.x25519PubKey})
    );
  }

  /// @dev Records the binding in storage, sends the L2 mirror message, emits `TeeAdded`.
  function _recordBinding(
    mapping(address tee => TeeBinding binding) storage _bindings,
    PortalContext memory _ctx,
    address _tee,
    TeeKeys memory _keys,
    bytes32 _pcr0Hash
  ) private returns (bytes32 key, uint256 index) {
    require(_tee != address(0), ZeroTee());
    require(_bindings[_tee].pcr0Hash == bytes32(0), AlreadyRegistered());
    _bindings[_tee] = TeeBinding({pcr0Hash: _pcr0Hash, keys: _keys});

    // L2 mirror message commits the Grumpkin pubkey (`pubKeyX/Y`) — same field user_data binds.
    bytes32 contentHash = Hash.sha256ToField(
      abi.encodeWithSignature("register_signer(address,bytes32,bytes32)", _tee, _keys.pubKeyX, _keys.pubKeyY)
    );

    (key, index) = _ctx.inbox
      .sendL2Message(
        DataStructures.L2Actor({actor: _ctx.l2Bridge, version: _ctx.rollupVersion}),
        contentHash,
        _ctx.constantSecretHash
      );

    emit TeeAdded(_tee, _keys.pubKeyX, _keys.pubKeyY, _keys.x25519PubKey, key, index);
  }

  function validatePcr0(
    bytes calldata _attestationTbs,
    INitroValidator.Ptrs memory _ptrs,
    mapping(bytes32 pcr0Hash => bool approved) storage _approvedPcr0,
    uint256 _maxAge
  ) internal view returns (bytes32 pcr0Hash) {
    if (_ptrs.pcrs.length == 0 || cborLength(_ptrs.pcrs[0]) == 0) {
      revert MissingTeePcr0();
    }

    pcr0Hash = keccak256(sliceCalldata(_attestationTbs, cborStart(_ptrs.pcrs[0]), cborLength(_ptrs.pcrs[0])));
    require(_approvedPcr0[pcr0Hash], UnapprovedTeePcr0(pcr0Hash));
    require(_ptrs.timestamp + _maxAge * 1000 >= block.timestamp * 1000, StaleTeeAttestation());
  }

  /**
   * @notice Recompute the Nitro `user_data` SHA-256 commitment and compare it to the one in the
   *         attestation document.
   * @dev The preimage is exactly the 128-byte layout the enclave hashes:
   *
   *        domain (12) || pubKeyX (32) || pubKeyY (32) || ethAddress (20) || x25519PubKey (32)
   *
   *      Bridge-context fields (portal, chainId, l2Bridge, rollupVersion) are NOT bound here —
   *      they're compiled into the enclave image, so PCR0 already commits to which deployment
   *      the enclave was built for. Approving a specific PCR0 implicitly fixes the deployment.
   */
  function validateUserData(
    bytes calldata _attestationTbs,
    INitroValidator.Ptrs memory _ptrs,
    UserDataBinding memory _binding
  ) internal pure {
    bytes32 expectedUserData = _userDataDigest(_binding);

    if (cborIsNull(_ptrs.userData) || cborLength(_ptrs.userData) != 32) {
      revert InvalidTeeRegistrationUserData();
    }
    bytes memory actualUserDataBytes = sliceCalldata(_attestationTbs, cborStart(_ptrs.userData), 32);
    bytes32 actualUserData = bytes32(actualUserDataBytes);
    require(actualUserData == expectedUserData, InvalidTeeRegistrationUserData());
  }

  /// @dev Builds the 128-byte preimage and SHA-256s it.
  function _userDataDigest(UserDataBinding memory _binding) private pure returns (bytes32) {
    return sha256(
      abi.encodePacked(USER_DATA_DOMAIN_PREFIX, _binding.pubKeyX, _binding.pubKeyY, _binding.tee, _binding.x25519PubKey)
    );
  }

  function cborType(CborElement _ptr) internal pure returns (uint8) {
    return uint8(CborElement.unwrap(_ptr));
  }

  function cborStart(CborElement _ptr) internal pure returns (uint256) {
    return uint80(CborElement.unwrap(_ptr) >> 80);
  }

  function cborLength(CborElement _ptr) internal pure returns (uint256) {
    uint8 typ = cborType(_ptr);
    if (typ == 0x40 || typ == 0x60) {
      return uint64(CborElement.unwrap(_ptr) >> 160);
    }
    return 0;
  }

  function cborIsNull(CborElement _ptr) internal pure returns (bool) {
    uint8 typ = cborType(_ptr);
    return typ == 0xf6 || typ == 0xf7;
  }

  function sliceCalldata(bytes calldata _data, uint256 _start, uint256 _length) internal pure returns (bytes memory) {
    return _data[_start:_start + _length];
  }
}
