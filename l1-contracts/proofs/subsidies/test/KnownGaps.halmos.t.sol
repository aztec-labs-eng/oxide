// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Math} from "@oz/utils/math/Math.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {DepositSubsidySetup, PlainWithdrawalSubsidySetup} from "./SubsidySetup.sol";

contract DepositSubsidyKnownGapsHalmosTest is DepositSubsidySetup {
  function check_gap_depositPricesEveryTokenAtOneDollar(uint128 _usdPerEth) public {
    feed.set(int256(uint256(_usdPerEth)), block.timestamp);
    assert(subsidy.exposedTokenWeiPerEth() == Math.mulDiv(_usdPerEth, 1e18, 1e8));
  }
}

contract PlainWithdrawalSubsidyKnownGapsHalmosTest is PlainWithdrawalSubsidySetup {
  function check_gap_withdrawalPaysEverySubsidyInOneTransaction(
    uint8 _flowChoice,
    uint64 _startPriceWei,
    uint128 _maxSubsidy,
    uint40 _usdPerEth
  ) public {
    vm.assume(_flowChoice < 4);
    IExecutor.Flow flow = IExecutor.Flow(_flowChoice);
    vm.prank(OWNER);
    subsidy.setFlowPricing(
      flow, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: _startPriceWei, maxSubsidy: _maxSubsidy})
    );
    feed.set(int256(uint256(_usdPerEth)), block.timestamp);
    vm.prank(EXECUTOR);
    uint256 first = subsidy.paySubsidy(flow, RELAYER);
    vm.assume(first > 0);
    vm.prank(EXECUTOR);
    uint256 second = subsidy.paySubsidy(flow, RELAYER);
    assert(second == first);
  }
}
