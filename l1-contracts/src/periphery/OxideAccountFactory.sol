// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Errors} from "@periphery/Errors.sol";
import {OxideAccount} from "./OxideAccount.sol";

/// @notice Deploys each `OxideAccount` as an ERC-1167 clone of a single implementation with the bootstrap
///         address embedded in the clone's bytecode as an immutable arg. The CREATE2 address (salt 0) commits
///         to the bootstrap key while deployment pays only for the small proxy.
///
///         The implementation is the factory's first CREATE (its constructor deploys it at nonce 1), so
///         clients can derive it — and every account address — offline from the factory address alone.
contract OxideAccountFactory {
  address public immutable implementation;

  event AccountDeployed(address indexed bootstrap, address account);

  constructor() {
    implementation = address(new OxideAccount());
  }

  /// @notice Deploys the account for `bootstrap`, or returns it if already deployed. Idempotency is the
  ///         ERC-4337 factory convention: bundler simulation and estimation may call this for an existing
  ///         account and must get its address back rather than a revert.
  ///
  /// @dev    An account with a zero bootstrap owner could never validate a signature (its
  ///         `_rawSignatureValidation` rejects address(0) recoveries), so reject it here instead of deploying a
  ///         bricked account.
  function deploy(address bootstrap) external returns (address account) {
    if (bootstrap == address(0)) revert Errors.OxideAccountFactory__InvalidBootstrapOwner();
    account = predictAccountAddress(bootstrap);
    if (account.code.length > 0) {
      return account;
    }
    Clones.cloneDeterministicWithImmutableArgs(implementation, _args(bootstrap), bytes32(0));
    emit AccountDeployed(bootstrap, account);
  }

  /// @notice The deterministic account address for `bootstrap`, whether or not it is deployed.
  function predictAccountAddress(address bootstrap) public view returns (address) {
    return Clones.predictDeterministicAddressWithImmutableArgs(implementation, _args(bootstrap), bytes32(0));
  }

  /// @dev Immutable-args blob appended to each clone's bytecode; `bootstrapOwner()` decodes it.
  function _args(address bootstrap) private pure returns (bytes memory) {
    return abi.encode(bootstrap);
  }
}
