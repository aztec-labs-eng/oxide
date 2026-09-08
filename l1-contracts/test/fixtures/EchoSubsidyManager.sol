// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";

contract EchoSubsidyManager is IWithdrawalSubsidyManager {
  enum Mode {
    Zero,
    MeasuredGas,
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

  function batchProverSubsidy(uint256 _numClaims) external view override returns (uint256) {
    return _echo(_numClaims, 0);
  }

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
