// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {BasePaymaster} from "@account-abstraction/contracts/core/BasePaymaster.sol";
import {Eip7702Support} from "@account-abstraction/contracts/core/Eip7702Support.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {_packValidationData} from "@account-abstraction/contracts/core/Helpers.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/// @notice This paymaster sponsors a UserOp when presented a signature from the `signer`.
///         Used to pay for user operations based on off chain checks.
/// @dev    At this point we don't care about public bundling so we authorize who can be a bundler by checking
///         `tx.origin` to prevent griefing attacks.
contract OxidePaymaster is BasePaymaster {
  using MessageHashUtils for bytes32;

  address public immutable signer;

  mapping(address bundler => bool allowed) public $allowedBundler;

  event BundlerAllowed(address indexed bundler, bool allowed);

  constructor(IEntryPoint entryPoint, address _signer, address _firstAllowedBundler) BasePaymaster(entryPoint) {
    signer = _signer;
    $allowedBundler[_firstAllowedBundler] = true;
  }

  function setBundlerAllowed(address bundler, bool allowed) external onlyOwner {
    $allowedBundler[bundler] = allowed;
    emit BundlerAllowed(bundler, allowed);
  }

  /// @notice The digest the sponsor signs. Binds the op's identity, gas, and a validity window to
  ///         this paymaster and chain, excluding both the account signature and the paymaster
  ///         signature itself (only the paymaster gas-limit header is committed, not its data).
  /// @dev    The sponsor cannot sign EntryPoint's `userOpHash`: that hash commits to the whole
  ///         `paymasterAndData`, which carries this very signature. EntryPoint's EIP-7702 override is
  ///         reused so an EOA's installed delegate is part of the op's identity here too.
  function getHash(PackedUserOperation calldata userOp, uint48 validUntil, uint48 validAfter)
    public
    view
    returns (bytes32)
  {
    bytes32 overrideInitCodeHash = Eip7702Support._getEip7702InitCodeHashOverride(userOp);
    return keccak256(
      abi.encode(
        userOp.sender,
        userOp.nonce,
        overrideInitCodeHash != 0 ? overrideInitCodeHash : keccak256(userOp.initCode),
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
