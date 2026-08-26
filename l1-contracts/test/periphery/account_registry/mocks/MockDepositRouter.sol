// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositRouter} from "@periphery/interfaces/IDepositRouter.sol";

/// @dev Deposit depositRouter stand-in: the AccountRegistry only ever calls `rollupVersion()`, which is settable
///      so tests can create a version mismatch between a resolver operator's depositRouter and a user record.
contract MockDepositRouter is IDepositRouter {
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

  function relayedDeposit(address, address, uint256, bytes32)
    external
    pure
    override
    returns (bytes32, uint256, uint256)
  {
    revert("MockDepositRouter: relayedDeposit unused");
  }
}
