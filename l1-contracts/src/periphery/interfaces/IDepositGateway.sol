// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IDepositPool} from "./IDepositPool.sol";
import {IPoolRegistry} from "./IPoolRegistry.sol";

/// @notice Deposit gateway metadata used by the deposit subsidy manager.
interface IDepositGateway is IDepositPool, IPoolRegistry {
  function PORTAL() external view returns (address);

  function TOKEN() external view returns (IERC20);
}
