// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./IDepositPool.sol";

interface ISIPA {
  function sweep(address token, address relayer, bytes calldata intentData, bytes calldata proofs) external;

  function depositPool() external view returns (IDepositPool);

  function depositFee() external view returns (uint256);
}
