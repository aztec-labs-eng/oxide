// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {BasePaymaster} from "@account-abstraction/contracts/core/BasePaymaster.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {_packValidationData} from "@account-abstraction/contracts/core/Helpers.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/// @title OxidePaymaster
/// @notice Pays the gas for a user operation that carries a signature from `signer`. Sponsorship is decided off
///         chain; this contract only checks the signature, its validity window, and that an approved bundler is
///         relaying the operation.
/// @dev Sponsorship data sits in `paymasterAndData` after the standard paymaster header, as
///      `uint48 validUntil ++ uint48 validAfter ++ signature`.
/// @dev The bundler check reads `tx.origin`, which puts this paymaster outside the public-mempool validation
///      rules. That is deliberate: only allowlisted bundlers submit these operations, and the check is what stops
///      a stranger from draining the deposit by griefing.
contract OxidePaymaster is BasePaymaster {
  using MessageHashUtils for bytes32;

  /// @notice The sponsor. Its signature is the only thing that makes this paymaster pay.
  address public immutable signer;

  /// @notice Bundlers permitted to submit operations this paymaster sponsors.
  mapping(address bundler => bool allowed) public $allowedBundler;

  event BundlerAllowed(address indexed bundler, bool allowed);

  /// @param entryPoint ERC-4337 EntryPoint this paymaster deposits into.
  /// @param _signer Sponsor whose signature authorises payment.
  /// @param _firstAllowedBundler Bundler allowed from deployment.
  constructor(IEntryPoint entryPoint, address _signer, address _firstAllowedBundler) BasePaymaster(entryPoint) {
    signer = _signer;
    $allowedBundler[_firstAllowedBundler] = true;
  }

  /// @notice Adds or removes a bundler from the allowlist. Owner only.
  /// @param bundler Bundler address.
  /// @param allowed True to allow, false to revoke.
  function setBundlerAllowed(address bundler, bool allowed) external onlyOwner {
    $allowedBundler[bundler] = allowed;
    emit BundlerAllowed(bundler, allowed);
  }

  /// @notice The digest the sponsor signs to sponsor `userOp`.
  /// @dev Binds the operation's identity, its gas parameters, this paymaster, this chain, and the validity window.
  ///      Two things are deliberately left out so signing can happen before they exist: the account's own
  ///      signature, and the sponsorship signature itself (only this paymaster's gas-limit header is covered, not
  ///      the data that follows it).
  /// @param userOp Operation being sponsored.
  /// @param validUntil Timestamp after which the sponsorship expires.
  /// @param validAfter Timestamp before which the sponsorship is not yet live.
  /// @return The digest, to be signed as an EIP-191 message.
  function getHash(PackedUserOperation calldata userOp, uint48 validUntil, uint48 validAfter)
    public
    view
    returns (bytes32)
  {
    return keccak256(
      abi.encode(
        userOp.sender,
        userOp.nonce,
        keccak256(userOp.initCode),
        keccak256(userOp.callData),
        userOp.accountGasLimits,
        userOp.preVerificationGas,
        userOp.gasFees,
        keccak256(userOp.paymasterAndData[PAYMASTER_VALIDATION_GAS_OFFSET:PAYMASTER_DATA_OFFSET]),
        block.chainid,
        address(this),
        validUntil,
        validAfter
      )
    );
  }

  /// @dev Sponsors the operation when the signature over `getHash` recovers to `signer` and `tx.origin` is an
  ///      allowed bundler. A failure is reported to the EntryPoint through the validation data rather than a
  ///      revert, so simulation can tell it apart from a broken operation. No context is returned; there is no
  ///      post-op work.
  function _validatePaymasterUserOp(PackedUserOperation calldata userOp, bytes32, uint256)
    internal
    view
    override
    returns (bytes memory context, uint256 validationData)
  {
    (uint48 validUntil, uint48 validAfter, bytes calldata signature) = _parsePaymasterData(userOp.paymasterAndData);
    bool failed =
      ECDSA.recover(getHash(userOp, validUntil, validAfter).toEthSignedMessageHash(), signature) != signer
      || !$allowedBundler[tx.origin];
    return ("", _packValidationData(failed, validUntil, validAfter));
  }

  /// @dev Splits the sponsorship payload out of `paymasterAndData`. Reverts on a payload shorter than the two
  ///      timestamps.
  function _parsePaymasterData(bytes calldata paymasterAndData)
    internal
    pure
    returns (uint48 validUntil, uint48 validAfter, bytes calldata signature)
  {
    bytes calldata data = paymasterAndData[PAYMASTER_DATA_OFFSET:];
    validUntil = uint48(bytes6(data[0:6]));
    validAfter = uint48(bytes6(data[6:12]));
    signature = data[12:];
  }
}
