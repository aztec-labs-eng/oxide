// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";

/// @dev Deposit pool stand-in: the Registry only ever calls `rollupVersion()`, which is settable
///      so tests can create a version mismatch between a resolver's pool and a user record.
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

  function tippedDeposit(address, address, uint256, bytes32, address, IDepositFeeStore)
    external
    pure
    override
    returns (bytes32, uint256, uint256)
  {
    revert("MockDepositPool: tippedDeposit unused");
  }
}
