// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IWithdrawalSubsidy {
  function payWithdrawalSubsidy(address _tipRecipient) external returns (uint256 subsidy);
}
