// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {OxideAccount} from "./OxideAccount.sol";

/// @notice Deploys `OxideAccount` instances at a CREATE2 address derived solely from a bootstrap address.
///         The account owner can always discover their account just with their bootstrap address.
contract OxideAccountFactory {
  event AccountDeployed(address indexed bootstrap, address account);

  /// @notice Deploys the account for `bootstrap`, or returns it if already deployed. Idempotency is the
  ///         ERC-4337 factory convention: bundler simulation and estimation may call this for an existing
  ///         account and must get its address back rather than a revert.
  function deploy(address bootstrap) external returns (address account) {
    bytes memory initCode = _initCode(bootstrap);
    account = Create2.computeAddress(bytes32(0), keccak256(initCode));
    if (account.code.length > 0) {
      return account;
    }
    Create2.deploy(0, bytes32(0), initCode);
    emit AccountDeployed(bootstrap, account);
  }

  /// @notice The deterministic account address for `bootstrap`, whether or not it is deployed.
  function predictAccountAddress(address bootstrap) external view returns (address) {
    return Create2.computeAddress(bytes32(0), keccak256(_initCode(bootstrap)));
  }

  function _initCode(address bootstrap) private pure returns (bytes memory) {
    return abi.encodePacked(type(OxideAccount).creationCode, abi.encode(bootstrap));
  }
}
