// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The portal's deposit entrypoint. `IOxidePortal` extends this, and the periphery deposit router
///         imports it to call into the portal — keeping the dependency pointing periphery -> core.
interface IOxidePortalDeposit {
  function deposit(bytes32 recipientCommitment, uint256 amount)
    external
    returns (bytes32 key, uint256 index, uint256 creditedAmount);
}
