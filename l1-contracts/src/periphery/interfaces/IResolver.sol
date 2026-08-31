// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The slice of a resolution module (`Resolver`) its on-chain consumers reach without importing the
///         concrete contract (which pulls in the verifier dependency). Everything coupled to concrete SIPA
///         implementations lives behind this interface, never in `AccountRegistry`: the registry only lists module
///         addresses.
interface IResolver {
  /// @notice True when `caller` is a SIPA clone the factory deployed of an implementation this module blesses. The
  ///         DepositGateway gates `relayedDeposit` on this so only a genuine SIPA can trigger a deposit subsidy.
  function isSIPA(address caller) external view returns (bool);
}
