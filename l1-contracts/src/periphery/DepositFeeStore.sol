// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";

/// @notice Flat sender-funded fee paid to the relayer that sweeps a SIPA. A source constant: no party can re-price a
///         SIPA that already holds funds.
contract DepositFeeStore is IDepositFeeStore {
  /// @notice 0.1 USD for every token, assuming a 6-decimal $1 stablecoin. Other decimals need a new store version.
  uint256 public constant DEPOSIT_FEE = 1e5;

  /// @inheritdoc IDepositFeeStore
  function depositFee(IERC20) external pure override returns (uint256) {
    return DEPOSIT_FEE;
  }
}
