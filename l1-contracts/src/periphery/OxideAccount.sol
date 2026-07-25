// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Account} from "@openzeppelin/contracts/account/Account.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {IEntryPoint} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";
import {P256} from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice ERC-4337 account bootstrapped by a secp256k1 key. While no r1 key is registered, the bootstrap key
///         signs UserOps directly; installing the first r1 key (itself a regular UserOp) permanently hands
///         control to r1 webauthn signatures.
contract OxideAccount is Account, ERC7821 {
  /// @dev A P-256 public key (the curve WebAuthn assertions sign over).
  struct R1Key {
    bytes32 qx;
    bytes32 qy;
  }

  /// @dev An r1 key plus opaque data-availability metadata (e.g. a passkey label).
  struct AuthKeyEntry {
    R1Key key;
    bytes metadata;
  }

  event AuthKeyAdded(R1Key key);
  event AuthKeyRemoved(R1Key key);
  event DataChanged(bytes32 indexed key, bytes value);

  /// @dev Clones run this code via delegatecall, so `address(this)` only equals this on the bare implementation.
  address private immutable IMPLEMENTATION = address(this);

  AuthKeyEntry[] internal authKeys;

  /// @dev Arbitrary user data (e.g. an xmtp handle), writable only through the account's own execution path.
  mapping(bytes32 key => bytes value) internal kvStore;

  function entryPoint() public pure override returns (IEntryPoint) {
    return ERC4337Utils.ENTRYPOINT_V08;
  }

  /// @notice The bootstrap key. Signs UserOps only while no r1 key is registered.
  function bootstrapOwner() public view returns (address) {
    if (address(this) == IMPLEMENTATION) revert Errors.OxideAccount__NotClone();
    return abi.decode(Clones.fetchCloneArgs(address(this)), (address));
  }

  /// @notice Appends an r1 key.
  function addAuthKey(R1Key calldata key, bytes calldata metadata) external onlyEntryPointOrSelf {
    if (!P256.isValidPublicKey(key.qx, key.qy)) revert Errors.OxideAccount__InvalidR1Key();

    authKeys.push(AuthKeyEntry({key: key, metadata: metadata}));
    emit AuthKeyAdded(key);
  }

  /// @notice Removes the r1 key at `index`. At least one key must always remain, so control never falls back to
  ///         the bootstrap key.
  /// @dev `expectedKey` guards against a stale or front-run index — swap-and-pop shifts indices, so a bare index
  ///      could silently delete the wrong key.
  function removeAuthKey(uint256 index, R1Key calldata expectedKey) external onlyEntryPointOrSelf {
    uint256 len = authKeys.length;
    if (index >= len) revert Errors.OxideAccount__AuthKeyIndexOutOfBounds();
    if (len == 1) revert Errors.OxideAccount__CannotRemoveLastKey();

    R1Key memory removed = authKeys[index].key;
    if (removed.qx != expectedKey.qx || removed.qy != expectedKey.qy) revert Errors.OxideAccount__AuthKeyMismatch();
    uint256 lastIndex = len - 1;
    if (index != lastIndex) {
      authKeys[index] = authKeys[lastIndex];
    }
    authKeys.pop();
    emit AuthKeyRemoved(removed);
  }

  function getAuthKeys() external view returns (AuthKeyEntry[] memory) {
    return authKeys;
  }

  function setData(bytes32 key, bytes calldata value) external onlyEntryPointOrSelf {
    kvStore[key] = value;
    emit DataChanged(key, value);
  }

  function getData(bytes32 key) external view returns (bytes memory) {
    return kvStore[key];
  }

  /// @dev The `signature` layout depends on account state: a raw secp256k1 signature by the bootstrap key while
  ///      no r1 key is registered, and `bytes32(keyIndex) ++ abi.encode(WebAuthnAuth)` once r1 keys exist (user
  ///      presence suffices, user verification is not required). Never reverts on clones, so a bad signature
  ///      reaches the ERC-4337 caller as `SIG_VALIDATION_FAILED`.
  function _rawSignatureValidation(bytes32 hash, bytes calldata signature) internal view override returns (bool) {
    if (authKeys.length == 0) {
      // `tryRecover` yields address(0) on failure.
      (address recovered,,) = ECDSA.tryRecover(hash, signature);
      return recovered != address(0) && recovered == bootstrapOwner();
    }

    if (signature.length < 32) return false;
    uint256 keyIndex = uint256(bytes32(signature[0:32]));
    if (keyIndex >= authKeys.length) return false;

    (bool decoded, WebAuthn.WebAuthnAuth calldata auth) = WebAuthn.tryDecodeAuth(signature[32:]);
    if (!decoded) return false;

    R1Key storage key = authKeys[keyIndex].key;
    return WebAuthn.verify(abi.encodePacked(hash), auth, key.qx, key.qy, false);
  }

  /// @dev Allow the EntryPoint (and self) to drive batched execution.
  function _erc7821AuthorizedExecutor(address caller, bytes32 mode, bytes calldata executionData)
    internal
    view
    override
    returns (bool)
  {
    return caller == address(entryPoint()) || super._erc7821AuthorizedExecutor(caller, mode, executionData);
  }
}
