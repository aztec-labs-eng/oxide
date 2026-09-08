// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./IDepositPool.sol";

/// @title ISIPA
/// @notice The part of a SIPA a subsidy manager drives when it sweeps one on a relayer's behalf: the sweep, plus
///         the pool and fee the SIPA's implementation pins. Deliberately narrow, so it reaches nothing of the
///         SIPA's custody or recovery surface.
interface ISIPA {
  /// @notice Sweep the SIPA's whole `token` balance to L2, paying `relayer` the fee the deposit funded.
  /// @param token Token being swept.
  /// @param relayer Account paid the fee.
  /// @param intentData The intent this SIPA's address commits to, revealed here.
  /// @param proofs Extra data the intent consumes; empty for a plain deposit.
  function sweep(address token, address relayer, bytes calldata intentData, bytes calldata proofs) external;

  /// @notice Pool a sweep settles into.
  function depositPool() external view returns (IDepositPool);

  /// @notice Fee a sweep pays its relayer.
  function depositFee() external view returns (uint256);
}
