// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice On-chain sanctions screen. Matches the Chainalysis sanctions oracle interface
///         (mainnet: 0x40C57923924B5c5c5455c48D93317139ADDaC8fb).
interface ISanctionsList {
  function isSanctioned(address addr) external view returns (bool);
}
