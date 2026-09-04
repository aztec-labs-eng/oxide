// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {SIPAIntent} from "@periphery/interfaces/ISIPAIntent.sol";

/// @dev Deposit pool stand-in: the Resolver only calls `rollupVersion()`, settable to create a version mismatch.
contract MockDepositPool is IDepositPool {
  uint256 internal version;

  constructor(uint256 _version) {
    version = _version;
  }

  function setRollupVersion(uint256 _version) external {
    version = _version;
  }

  function rollupVersion() external view override returns (uint256) {
    return version;
  }

  function relayedDeposit(address, address, uint256, bytes32, address, address, SIPAIntent)
    external
    pure
    override
    returns (bytes32, uint256, uint256)
  {
    revert("MockDepositPool: relayedDeposit unused");
  }
}
