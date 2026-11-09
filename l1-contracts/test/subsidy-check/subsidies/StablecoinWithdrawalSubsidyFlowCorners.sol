// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {StablecoinWithdrawalPayloadLib} from "@periphery/StablecoinWithdrawalPayloadLib.sol";
import {StablecoinWithdrawalSubsidySetup, SubsidyMath} from "@test/subsidy-check/subsidies/SubsidySetup.sol";

abstract contract StablecoinWithdrawalSubsidyFlowCorners is StablecoinWithdrawalSubsidySetup {
  uint256 internal constant FEED_TO_TOKEN_WEI = 1e10;
  uint8 internal constant ROUTE_USDC = StablecoinWithdrawalPayloadLib.ROUTE_USDC;
  uint8 internal constant ROUTE_USDT = StablecoinWithdrawalPayloadLib.ROUTE_USDT;
  uint8 internal constant ROUTE_ASSET = StablecoinWithdrawalPayloadLib.ROUTE_DAI;
  uint128 internal constant CORNER_GAS_SHARE = 15 ether;

  struct Flow {
    uint256 startPriceWei;
    uint256 cap;
    uint256 coverGas;
    uint256 unpricedGas;
    uint8 route;
    bool gasShare;
    uint256 targetWei;
    uint256 usdPerEth;
  }

  function _flow(
    uint256 _startPriceWei,
    uint256 _cap,
    uint256 _coverGas,
    uint256 _unpricedGas,
    uint8 _route,
    bool _gasShare,
    uint256 _targetWei,
    uint256 _usdPerEth
  ) internal pure returns (Flow memory) {
    return Flow(_startPriceWei, _cap, _coverGas, _unpricedGas, _route, _gasShare, _targetWei, _usdPerEth);
  }

  function _payload(Flow memory _f) internal pure returns (bytes memory) {
    return abi.encodePacked(
      _f.route, address(0xBEEF), _f.gasShare ? CORNER_GAS_SHARE : uint128(0), uint128(0), bytes32(0), uint128(0)
    );
  }

  function _minTip(uint256 _ceiling, uint256 _gasPrice, uint256 _tokenPerEth) internal view returns (uint256) {
    uint256 cost = SubsidyMath.required(_ceiling, _gasPrice, _tokenPerEth);
    uint256 paid = subsidy.exposedQuote(_ceiling, _tokenPerEth);
    return cost > paid ? cost - paid : 0;
  }

  function _atTheTarget(Flow memory _f) internal returns (uint256 tip, uint256 payout, uint256 required) {
    _price(_f.startPriceWei, _f.cap);
    _fundPot(_f.cap);
    _setPrices(_f.targetWei - SubsidyMath.MAX_PRIORITY_FEE_WEI, _f.targetWei);
    uint256 tokenPerEth = _f.usdPerEth * FEED_TO_TOKEN_WEI;
    tip = _minTip(subsidy.exposedRouteGasCeiling(_payload(_f)), _f.targetWei, tokenPerEth);
    payout = tip + subsidy.exposedQuote(_f.coverGas - _f.unpricedGas, tokenPerEth);
    required = SubsidyMath.required(_f.coverGas, _f.targetWei, tokenPerEth) + 1;
  }

  function _assertLiveAtTheTarget(Flow memory _f) internal {
    (uint256 tip, uint256 payout, uint256 required) = _atTheTarget(_f);
    assertGt(tip, 0, "the subsidy alone pays the ceiling at the target, so the corner does not test the tip");
    assertGe(payout, required, "the min tip of the route does not make the flow live at its target");
  }

  function _assertShortAtTheTarget(Flow memory _f) internal {
    (, uint256 payout, uint256 required) = _atTheTarget(_f);
    assertLt(payout, required, "a known gap is live at its target: remove it from flows.GAP_FLOWS");
  }
}
