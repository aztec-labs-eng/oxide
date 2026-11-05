// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {DepositSubsidySetup} from "./SubsidySetup.sol";

contract DepositSubsidyReadsHalmosTest is DepositSubsidySetup {
  function check_read_openMeterMarksOnlyARelayerTransaction(
    bool _fromExecutor,
    address _relayer,
    bool _direct,
    bool _startedEmpty,
    address _payoutToken,
    uint32 _headGas
  ) public {
    executor.set(_direct, _startedEmpty, _payoutToken, _headGas);
    if (_fromExecutor) {
      vm.prank(address(executor));
    }
    DepositSubsidy.Meter memory meter = subsidy.exposedOpenMeter(1000, _relayer);
    if (meter.relayerTransaction) {
      assert(_fromExecutor && _relayer == address(executor) && _direct && _payoutToken == address(token));
      assert(meter.executorHeadGas == _headGas && meter.executorStartedEmpty == _startedEmpty);
    } else {
      assert(meter.executorHeadGas == 0 && meter.calldataGas == 0);
    }
  }
}
