// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The slice of a resolution module (`Resolver`) its on-chain consumers reach without importing the
///         concrete contract (which pulls in the verifier dependency). A module is stateless and derives the SIPA
///         address a payer sends to from these two pins, so `AccountRegistry.updateResolver` checks both before
///         installing one.
interface IResolver {
  /// @notice The permanent CREATE2 deployer this module derives SIPA addresses through.
  function SIPA_FACTORY() external view returns (address);

  /// @notice The registry whose user and resolver-operator records this module resolves against.
  function REGISTRY() external view returns (address);
}
