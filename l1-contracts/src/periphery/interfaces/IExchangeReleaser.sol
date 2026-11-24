// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IExchangeReleaser {
  // solhint-disable oxide/no-comments
  /// @notice The amount of the resource token that a caller pays for each release.
  function threshold() external view returns (uint256);

  /// @notice The maximum number of assets that one release can take from the jar.
  function maxReleaseLength() external view returns (uint256);

  /// @notice Replaces the release terms, and cancels the releases that are pending. Only the config setter or owner.
  function setConfig(address _resource, address _resourceRecipient, uint256 _threshold, uint256 _maxReleaseLength)
    external;
  // solhint-enable oxide/no-comments
}
