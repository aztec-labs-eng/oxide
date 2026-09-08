// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Account} from "@openzeppelin/contracts/account/Account.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {ERC7739} from "@openzeppelin/contracts/utils/cryptography/signers/draft-ERC7739.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {IEntryPoint} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";
import {P256} from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title OxideAccount
/// @notice A smart account controlled by its owner's passkeys. It starts out under a plain Ethereum key, and the
///         first passkey registered takes over for good: from then on only passkey signatures move it, and at
///         least one passkey is always kept, so the starting key never regains control.
/// @dev ERC-4337 account with ERC-7821 batched execution and ERC-7739 nested typed-data signatures. Every account
///      is an ERC-1167 clone of one implementation carrying its bootstrap address as an immutable arg, so the
///      account address follows from that key alone and deployment only pays for the proxy.
contract OxideAccount is Account, ERC7821, ERC7739 {
  /// @dev A P-256 public key, the curve WebAuthn assertions are made over.
  struct R1Key {
    bytes32 qx;
    bytes32 qy;
  }

  /// @dev An r1 key together with opaque metadata the client attaches to it, such as a passkey label.
  struct AuthKeyEntry {
    R1Key key;
    bytes metadata;
  }

  /// @notice An r1 key was appended. Its index, needed to sign with it, is its position in `getAuthKeys`.
  event AuthKeyAdded(R1Key key);
  event AuthKeyRemoved(R1Key key);
  event DataChanged(bytes32 indexed key, bytes value);

  /// @dev Clones delegatecall this code, so `address(this)` matches only on the bare implementation.
  address private immutable IMPLEMENTATION = address(this);

  AuthKeyEntry[] internal authKeys;

  mapping(bytes32 key => bytes value) internal kvStore;

  constructor() EIP712("OxideAccount", "1") {}

  /// @notice The ERC-4337 EntryPoint this account answers to.
  function entryPoint() public pure override returns (IEntryPoint) {
    return ERC4337Utils.ENTRYPOINT_V08;
  }

  /// @notice The secp256k1 address the account was created for. It can sign user operations only while no r1 key
  ///         is registered.
  /// @dev Decoded from the clone's immutable args. Reverts on the bare implementation, which has none and is not
  ///      itself an account.
  function bootstrapOwner() public view returns (address) {
    if (address(this) == IMPLEMENTATION) revert Errors.OxideAccount__NotClone();
    return abi.decode(Clones.fetchCloneArgs(address(this)), (address));
  }

  /// @notice Registers a passkey on this account.
  /// @dev Callable only through the EntryPoint or by the account itself, so adding a key is an operation the
  ///      account's current signer has already authorised. Reverts unless `key` is a point on the P-256 curve.
  /// @param key The r1 public key to append.
  /// @param metadata Opaque client data stored with the key.
  function addAuthKey(R1Key calldata key, bytes calldata metadata) external onlyEntryPointOrSelf {
    if (!P256.isValidPublicKey(key.qx, key.qy)) revert Errors.OxideAccount__InvalidR1Key();

    authKeys.push(AuthKeyEntry({key: key, metadata: metadata}));
    emit AuthKeyAdded(key);
  }

  /// @notice Removes a registered passkey. The last one cannot be removed.
  /// @dev Callable only through the EntryPoint or by the account itself. Removal is swap-and-pop, so it moves the
  ///      final entry into `index` and every later index shifts; `expectedKey` must equal the key currently at
  ///      `index`, which is what stops a stale or front-run index from deleting the wrong key.
  /// @param index Position of the key in `getAuthKeys`.
  /// @param expectedKey The key the caller believes sits at `index`.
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

  /// @notice Every registered passkey, in index order.
  function getAuthKeys() external view returns (AuthKeyEntry[] memory) {
    return authKeys;
  }

  /// @notice Stores a value the account owner publishes about itself, such as a messaging handle.
  /// @dev Callable only through the EntryPoint or by the account itself.
  /// @param key Slot to write.
  /// @param value Bytes to store; overwrites whatever was there.
  function setData(bytes32 key, bytes calldata value) external onlyEntryPointOrSelf {
    kvStore[key] = value;
    emit DataChanged(key, value);
  }

  /// @notice Reads a value written by `setData`. Empty when nothing was written.
  function getData(bytes32 key) external view returns (bytes memory) {
    return kvStore[key];
  }

  /// @dev Signature check behind both the user-operation path and ERC-1271. Returns false rather than reverting
  ///      on an account, so the EntryPoint sees `SIG_VALIDATION_FAILED`.
  ///
  ///      While no r1 key is registered, `signature` is a secp256k1 signature by `bootstrapOwner` over `hash`.
  ///      Once one is, `signature` is `bytes32(keyIndex) ++ abi.encode(WebAuthnAuth)` and the assertion from that
  ///      key is verified over `hash`, which is either the v0.8 `userOpHash` or the ERC-7739 nested digest. User
  ///      verification is not required, so a user-presence assertion is accepted.
  function _rawSignatureValidation(bytes32 hash, bytes calldata signature) internal view override returns (bool) {
    if (authKeys.length == 0) {
      // `tryRecover` yields address(0) on failure, which a zero bootstrap owner would match; the factory refuses
      // to deploy one, and this rejects it a second time.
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

  /// @dev Lets the EntryPoint drive ERC-7821 batched execution, alongside the account itself.
  function _erc7821AuthorizedExecutor(address caller, bytes32 mode, bytes calldata executionData)
    internal
    view
    override
    returns (bool)
  {
    return caller == address(entryPoint()) || super._erc7821AuthorizedExecutor(caller, mode, executionData);
  }
}
