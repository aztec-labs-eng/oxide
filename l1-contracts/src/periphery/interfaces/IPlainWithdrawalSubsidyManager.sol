// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/// @notice Interface for a subsidy budget used by PlainWithdrawalExecutor.
interface IPlainWithdrawalSubsidyManager {
  function PORTAL() external view returns (address);

  function EXECUTOR() external view returns (address);

  function TOKEN() external view returns (IERC20);

  /// @notice Pays a quote directly to the relayer tip recipient.
  function claimPlainWithdrawalSubsidy(address _tipRecipient) external returns (uint256 subsidy);
}
