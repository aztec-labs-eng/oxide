// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

contract MockFeeAssetRollup {
  uint256 public getEthPerFeeAsset;

  constructor(uint256 _ethPerFeeAsset) {
    getEthPerFeeAsset = _ethPerFeeAsset;
  }

  function set(uint256 _ethPerFeeAsset) external {
    getEthPerFeeAsset = _ethPerFeeAsset;
  }
}
