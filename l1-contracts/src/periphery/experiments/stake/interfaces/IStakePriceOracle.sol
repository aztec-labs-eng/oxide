// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IStakePriceOracle {
  function assetToDai(uint256 _assets) external view returns (uint256);

  function ethToDai(uint256 _wei) external view returns (uint256);
}
