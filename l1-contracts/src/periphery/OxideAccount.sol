// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Account} from "@openzeppelin/contracts/account/Account.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {IEntryPoint} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {WebAuthn} from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";
import {P256} from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/// @notice ERC-4337 account bootstrapped by a secp256k1 key, then upgraded to verifying r1 webauthn signatures.
///         When create2 deployed, the account address is derived solely from the bootstrap key.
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

  /// @notice The one-way handover from the bootstrap key to r1 keys happened.
  event Upgraded();
  /// @notice An r1 key was added. Its index is recoverable via `getAuthKeys`.
  event AuthKeyAdded(R1Key key);
  /// @notice An r1 key was removed.
  event AuthKeyRemoved(R1Key key);

  error AlreadyUpgraded();
  error NotUpgraded();
  error InvalidUpgradeSignature();
  error InvalidR1Key();
  error AuthKeyIndexOutOfBounds();
  error CannotRemoveLastKey();
  error AuthKeyMismatch();

  /// @dev Binds an upgrade authorization to this chain, account, and the full key entry (including
  ///      metadata) so the bootstrap signature cannot be replayed against another deployment, nor relayed
  ///      with substituted metadata.
  bytes32 private constant UPGRADE_TYPEHASH =
    keccak256("OxideAccountUpgrade(uint256 chainId,address account,bytes32 qx,bytes32 qy,bytes metadata)");

  /// @notice The bootstrap key. Consulted only while `!upgraded`, to authorize the handover.
  address public immutable bootstrapOwner;

  /// @notice True once the bootstrap key has handed control to r1 keys. Never returns to false.
  bool public upgraded;

  AuthKeyEntry[] internal authKeys;

  constructor(address _bootstrapOwner) {
    bootstrapOwner = _bootstrapOwner;
  }

  function entryPoint() public pure override returns (IEntryPoint) {
    return ERC4337Utils.ENTRYPOINT_V08;
  }

  /// @notice Retire the bootstrap key and install the first r1 key.
  ///
  /// @dev    Authorized by a secp256k1 signature from the bootstrap key over `(chainId, this, key, metadata)`, so it
  ///         can be relayed by anyone yet only the bootstrap holder can choose the key and its metadata. Callable
  ///         once.
  function upgradeToR1(R1Key calldata key, bytes calldata metadata, bytes calldata k1Sig) external {
    if (upgraded) revert AlreadyUpgraded();
    if (!P256.isValidPublicKey(key.qx, key.qy)) revert InvalidR1Key();

    bytes32 digest =
      keccak256(abi.encode(UPGRADE_TYPEHASH, block.chainid, address(this), key.qx, key.qy, keccak256(metadata)));
    if (ECDSA.recover(MessageHashUtils.toEthSignedMessageHash(digest), k1Sig) != bootstrapOwner) {
      revert InvalidUpgradeSignature();
    }

    upgraded = true;
    authKeys.push(AuthKeyEntry({key: key, metadata: metadata}));

    emit Upgraded();
    emit AuthKeyAdded(key);
  }

  /// @notice Appends an r1 key. Authorized by an existing r1 key via the UserOp path.
  function addAuthKey(R1Key calldata key, bytes calldata metadata) external onlyEntryPointOrSelf {
    if (!upgraded) revert NotUpgraded();
    if (!P256.isValidPublicKey(key.qx, key.qy)) revert InvalidR1Key();

    authKeys.push(AuthKeyEntry({key: key, metadata: metadata}));
    emit AuthKeyAdded(key);
  }

  /// @notice Removes the r1 key at `index` (swap-and-pop). At least one key must always remain.
  ///
  /// @dev    `expectedKey` must equal the key currently at `index`; otherwise reverts. Guards against a stale or
  ///         front-run index (swap-and-pop shifts indices) silently deleting the wrong key.
  function removeAuthKey(uint256 index, R1Key calldata expectedKey) external onlyEntryPointOrSelf {
    uint256 len = authKeys.length;
    if (index >= len) revert AuthKeyIndexOutOfBounds();
    if (len == 1) revert CannotRemoveLastKey();

    R1Key memory removed = authKeys[index].key;
    if (removed.qx != expectedKey.qx || removed.qy != expectedKey.qy) revert AuthKeyMismatch();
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

  /// @notice Used by the `Account` contract to verify a signature.
  ///
  /// @dev Never reverts, so the ERC-4337 and ERC-1271 callers get `SIG_VALIDATION_FAILED`
  /// @dev `signature` is `bytes32(keyIndex) ++ abi.encode(WebAuthnAuth)`. Validates the assertion
  ///      from the selected r1 key over `hash` (the v0.8 `userOpHash`). `requireUV` is false: a
  ///      user-presence assertion suffices.
  function _rawSignatureValidation(bytes32 hash, bytes calldata signature) internal view override returns (bool) {
    if (!upgraded || signature.length < 32) return false;

    uint256 keyIndex = uint256(bytes32(signature[0:32]));
    if (keyIndex >= authKeys.length) return false;

    (bool decoded, WebAuthn.WebAuthnAuth calldata auth) = WebAuthn.tryDecodeAuth(signature[32:]);
    if (!decoded) return false;

    R1Key storage key = authKeys[keyIndex].key;
    return WebAuthn.verify(abi.encodePacked(hash), auth, key.qx, key.qy, false);
  }

  /// @dev Allow the EntryPoint (and self) to drive batched execution, but only after the r1 handover.
  function _erc7821AuthorizedExecutor(address caller, bytes32 mode, bytes calldata executionData)
    internal
    view
    override
    returns (bool)
  {
    if (!upgraded) return false;
    return caller == address(entryPoint()) || super._erc7821AuthorizedExecutor(caller, mode, executionData);
  }
}
