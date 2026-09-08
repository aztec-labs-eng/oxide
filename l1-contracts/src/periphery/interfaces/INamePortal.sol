// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title INamePortal
/// @notice Reports the name a user holds in the `NameRegistry` to L2, as an L1 -> L2 message.
interface INamePortal {
  /// @notice Send the name `user` currently holds to `l2Recipient`.
  /// @dev Permissionless: the registry is the source of truth, so anyone may relay what it already says. Reverts
  ///      when `user` holds no name.
  /// @param user Owner whose name is reported.
  /// @param l2Recipient L2 contract the message is addressed to.
  /// @param rollupVersion Rollup whose inbox carries the message.
  /// @return key Inbox message key.
  /// @return index Inbox leaf index.
  function notify(address user, bytes32 l2Recipient, uint256 rollupVersion)
    external
    returns (bytes32 key, uint256 index);
}
