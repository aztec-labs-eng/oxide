// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice Pays the flat subsidy for a typed Portal prover-tip claim.
interface IProverSubsidyManager {
  /// @notice Return the current subsidy for `_claimCount` valid claims.
  function proverSubsidy(uint256 _claimCount) external view returns (uint256);

  /// @notice Transfer a quoted subsidy to `_recipient`.
  /// @dev Only the configured Portal can call this function.
  function release(uint256 _amount, address _recipient) external;
}
