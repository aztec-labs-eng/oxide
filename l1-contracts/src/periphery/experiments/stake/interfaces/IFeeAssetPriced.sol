// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IFeeAssetPriced {
  function getEthPerFeeAsset() external view returns (uint256);
}
