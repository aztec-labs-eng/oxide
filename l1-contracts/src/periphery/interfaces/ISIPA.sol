// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./IDepositPool.sol";

/// @notice The slice of a SIPA a subsidy manager drives when it sweeps one for a relayer: the sweep itself, plus the
///         pool and fee store the clone resolves from the name registry. Deliberately narrow — nothing here has
///         business with a SIPA's custody or recovery surface.
interface ISIPA {
  function sweep(address token, address relayer, bytes calldata intentData, bytes calldata proofs) external;

  function depositPool() external view returns (IDepositPool);

  function depositFeeStore() external view returns (address);
}
