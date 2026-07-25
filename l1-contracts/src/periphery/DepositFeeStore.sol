// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";

// 0.25 USD in an 18-decimal stablecoin.
uint256 constant DEPOSIT_FEE = 25e16;

/// @notice Stores the fee paid by the sender. Address of this is injected into SIPA by the resolver during
/// resolution.
/// @dev It's a contract as eventually we will want SIPA supporting multiple tokens.
contract DepositFeeStore is IDepositFeeStore {
  function depositFee(IERC20) external pure override returns (uint256) {
    return DEPOSIT_FEE;
  }
}
