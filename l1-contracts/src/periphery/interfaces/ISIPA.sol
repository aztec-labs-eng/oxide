// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./IDepositPool.sol";

/// @notice The slice of a SIPA the Pool drives when it sweeps one for a relayer: the sweep itself, and the pool the
///         clone's immutable args bind it to. Deliberately narrow — the Pool has no business with a SIPA's custody
///         or recovery surface.
interface ISIPA {
  function sweep(
    address token,
    address relayer,
    address subsidyManager,
    bytes calldata intentData,
    bytes calldata proofs
  ) external;

  function depositPool() external view returns (IDepositPool);

  function depositFeeStore() external view returns (address);
}
