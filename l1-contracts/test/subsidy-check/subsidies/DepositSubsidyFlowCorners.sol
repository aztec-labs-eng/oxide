// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Math} from "@oz/utils/math/Math.sol";
import {DepositSubsidySetup, SubsidyMath} from "@test/subsidy-check/subsidies/SubsidySetup.sol";

abstract contract DepositSubsidyFlowCorners is DepositSubsidySetup {
  uint256 internal constant FEED_TO_TOKEN_WEI = 1e10;

  struct Flow {
    uint256 fee;
    uint128 profit;
    uint128 cap;
    uint256 coverGas;
    uint256 unpricedGas;
    uint256 targetWei;
    uint256 usdPerEth;
  }

  function _flow(
    uint256 _fee,
    uint128 _profit,
    uint128 _cap,
    uint256 _coverGas,
    uint256 _unpricedGas,
    uint256 _targetWei,
    uint256 _usdPerEth
  ) internal pure returns (Flow memory) {
    return Flow(_fee, _profit, _cap, _coverGas, _unpricedGas, _targetWei, _usdPerEth);
  }

  function _atTheTarget(Flow memory _f) internal returns (uint256 payout, uint256 required) {
    _configure(_f.profit, _f.cap);
    _fundPot(_f.cap);
    _setPrices(_f.targetWei - SubsidyMath.MAX_PRIORITY_FEE_WEI, _f.targetWei);
    uint256 tokenPerEth = _f.usdPerEth * FEED_TO_TOKEN_WEI;
    payout = _f.fee + subsidy.exposedQuote(_f.fee, _f.coverGas - _f.unpricedGas, tokenPerEth);
    required = SubsidyMath.required(_f.coverGas, _f.targetWei, tokenPerEth) + 1;
  }

  function _assertLiveAtTheTarget(Flow memory _f) internal {
    (uint256 payout, uint256 required) = _atTheTarget(_f);
    assertGe(payout, required, "the flow is not live at its target with a 1 token-wei margin");
  }

  function _assertShortAtTheTarget(Flow memory _f) internal {
    (uint256 payout, uint256 required) = _atTheTarget(_f);
    assertLt(payout, required, "a known gap is live at its target: remove it from flows.GAP_FLOWS");
  }

  function _assertLiveAtLowerPrices(Flow memory _f, uint256[5] memory _lower) internal {
    _configure(_f.profit, _f.cap);
    _fundPot(_f.cap);
    uint256 gasPrice = bound(_lower[0], 1, _f.targetWei);
    uint256 tip = bound(_lower[1], 0, Math.min(gasPrice, SubsidyMath.MAX_PRIORITY_FEE_WEI));
    uint256 tokenPerEth = bound(_lower[2], 1, _f.usdPerEth) * FEED_TO_TOKEN_WEI;
    uint256 cover = bound(_lower[3], 0, _f.coverGas);
    uint256 priced = bound(_lower[4], cover > _f.unpricedGas ? cover - _f.unpricedGas : 0, cover);
    _setPrices(gasPrice - tip, gasPrice);

    uint256 payout = _f.fee + subsidy.exposedQuote(_f.fee, priced, tokenPerEth);

    assertGe(
      payout,
      SubsidyMath.required(cover, gasPrice, tokenPerEth),
      "a relay within the flow's gas row at a lower price is not live"
    );
  }
}
