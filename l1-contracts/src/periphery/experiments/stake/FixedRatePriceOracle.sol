// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IStakePriceOracle} from "@periphery/experiments/stake/interfaces/IStakePriceOracle.sol";
import {StakeErrors} from "@periphery/experiments/stake/StakeErrors.sol";

contract FixedRatePriceOracle is IStakePriceOracle, Ownable {
  uint256 public constant RATE_PRECISION = 1e18;
  uint256 internal constant MAINNET_CHAIN_ID = 1;

  uint256 public assetRate;
  uint256 public ethRate;

  event RatesSet(uint256 assetRate, uint256 ethRate);

  constructor(uint256 _assetRate, uint256 _ethRate, address _owner) Ownable(_owner) {
    require(block.chainid != MAINNET_CHAIN_ID, StakeErrors.FixedRatePriceOracle__TestnetOnly());
    _setRates(_assetRate, _ethRate);
  }

  function setRates(uint256 _assetRate, uint256 _ethRate) external onlyOwner {
    _setRates(_assetRate, _ethRate);
  }

  function assetToDai(uint256 _assets) external view returns (uint256) {
    return (_assets * assetRate) / RATE_PRECISION;
  }

  function ethToDai(uint256 _wei) external view returns (uint256) {
    return (_wei * ethRate) / RATE_PRECISION;
  }

  function _setRates(uint256 _assetRate, uint256 _ethRate) private {
    assetRate = _assetRate;
    ethRate = _ethRate;
    emit RatesSet(_assetRate, _ethRate);
  }
}
