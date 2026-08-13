// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";

/// @notice `IWithdrawalSubsidyManager` that returns one of its own inputs as the quote, so a test can read what
///         the Pool passed it.
///
/// @dev    The Pool quotes managers with `view` (so the call is a STATICCALL), which means a recording mock
///         cannot write what it saw to storage. Echoing an input through the return value is the only way to
///         observe it, and the Pool's return values then carry it out to the test.
///
///         `Zero` also serves as a constant-gas no-op manager for tests that only need the Pool to have one.
contract EchoSubsidyManager is IWithdrawalSubsidyManager {
  enum Mode {
    /// @dev Always quote zero.
    Zero,
    /// @dev Quote the `_measuredGasUsed` the Pool measured.
    MeasuredGas,
    /// @dev Quote the number of non-reverted operations the Pool reported.
    Count
  }

  Mode public immutable MODE;

  constructor(Mode _mode) {
    MODE = _mode;
  }

  function batchWithdrawalSubsidy(address, uint256 _numNonRevertedOperations, uint256, uint256 _measuredGasUsed)
    external
    view
    override
    returns (uint256)
  {
    return _echo(_numNonRevertedOperations, _measuredGasUsed);
  }

  function batchProverSubsidy(address, uint256 _numNonRevertedOperations, uint256, uint256 _measuredGasUsed)
    external
    view
    override
    returns (uint256)
  {
    return _echo(_numNonRevertedOperations, _measuredGasUsed);
  }

  /// @dev Unauthenticated on purpose — the fixture only has to move the tokens a test funded it with, so the
  ///      Pool's settlement deltas can be checked. Fund it before quoting a non-zero subsidy.
  function release(IERC20 _token, uint256 _amount, address _to) external override {
    _token.transfer(_to, _amount);
  }

  function _echo(uint256 _count, uint256 _measuredGasUsed) internal view returns (uint256) {
    if (MODE == Mode.MeasuredGas) {
      return _measuredGasUsed;
    }
    if (MODE == Mode.Count) {
      return _count;
    }
    return 0;
  }
}
