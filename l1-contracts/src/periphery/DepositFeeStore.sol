// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";

/// @notice Flat sender-funded fee paid to the relayer that sweeps a SIPA: 0.1 BOLD (18 decimals), i.e. ~0.1 USD.
///         A source constant with no owner: no party can re-price a SIPA that already holds funds.
contract DepositFeeStore is IDepositFeeStore {
  function depositFee(IERC20) external pure override returns (uint256) {
    return 1e17;
  }
}
