// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IWithdrawalExecutor} from "@core/interfaces/IWithdrawalExecutor.sol";

interface IWithdrawalSubsidy {
  function paySubsidy(IWithdrawalExecutor.Flow _flow, address _tipRecipient) external returns (uint256 subsidy);
}
