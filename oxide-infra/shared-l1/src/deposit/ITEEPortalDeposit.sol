// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The portal's deposit entrypoint, declared here because shared-l1 can't depend on l1-contracts;
///         l1-contracts' `ITEEPortal` extends this so `TEEPortal` is compiler-checked against it.
/// TODO: revisit this layering. Why do we even have this shared-l1 thingy?
interface ITEEPortalDeposit {
  function deposit(bytes32 recipientHash, uint256 amount) external returns (bytes32 key, uint256 index);
}
