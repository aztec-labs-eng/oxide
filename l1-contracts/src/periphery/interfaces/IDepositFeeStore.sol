// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

interface IDepositFeeStore {
  function depositFee(IERC20 token) external view returns (uint256);
}
