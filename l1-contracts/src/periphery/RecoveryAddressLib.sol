// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

library RecoveryAddressLib {
  function deriveRecoveryAddress(bytes32 sharedSecretSalt, address account) internal pure returns (address) {
    return address(uint160(uint256(keccak256(abi.encode(sharedSecretSalt, account)))));
  }
}
