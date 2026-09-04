// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice Sends an L1 -> L2 message that reports the name a user holds in the `NameRegistry`.
interface INamePortal {
  function notify(address user, bytes32 l2Recipient, uint256 rollupVersion)
    external
    returns (bytes32 key, uint256 index);
}
