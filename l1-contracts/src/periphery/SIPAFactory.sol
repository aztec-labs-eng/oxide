// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {SIPA} from "./SIPA.sol";

/// @notice CREATE2 derivation and deployment for `SIPA` instances.  Kept as library out of Registry in order
/// for Registry bytecode to not cross EIP-170 code-size limit.
library SIPAFactory {
  /// @notice Computes the CREATE2 address of the deposit with a constant zero salt.
  function computeAddress(
    bytes32 recipientHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore
  ) public view returns (address) {
    return Create2.computeAddress(
      bytes32(0), keccak256(_initCode(recipientHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore))
    );
  }

  /// @notice Deploys the deposit at its deterministic CREATE2 address.
  function deploy(
    bytes32 recipientHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore
  ) public returns (address) {
    return Create2.deploy(
      0, bytes32(0), _initCode(recipientHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore)
    );
  }

  /// @dev CREATE2 init code: SIPA creation code with the ABI-encoded constructor args appended.
  function _initCode(
    bytes32 recipientHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore
  ) private pure returns (bytes memory) {
    return abi.encodePacked(
      type(SIPA).creationCode, abi.encode(recipientHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore)
    );
  }
}
