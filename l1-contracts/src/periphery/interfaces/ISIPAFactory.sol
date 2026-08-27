// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The slice of `SIPAFactory` its on-chain consumers reach without importing the concrete contract (which
///         carries the intent implementations it deploys).
interface ISIPAFactory {
  /// @notice True when `caller` is a clone this factory deployed of a blessed intent implementation. The Pool gates
  ///         `relayedDeposit` on this so only a genuine SIPA can trigger a deposit subsidy. The factory is permanent
  ///         and its blessed set is append-only, so an address that answers true here always will.
  function isSIPA(address caller) external view returns (bool);
}
