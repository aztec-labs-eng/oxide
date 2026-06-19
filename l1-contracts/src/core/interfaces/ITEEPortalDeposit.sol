// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The portal's deposit entrypoint. `ITEEPortal` extends this, and the periphery deposit pool
///         imports it to call into the portal — keeping the dependency pointing periphery -> core.
interface ITEEPortalDeposit {
  function deposit(bytes32 recipientHash, uint256 amount) external returns (bytes32 key, uint256 index);
}
