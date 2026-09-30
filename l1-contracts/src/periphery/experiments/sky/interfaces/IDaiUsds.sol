// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDaiUsds {
  function daiToUsds(address usr, uint256 wad) external;

  function usdsToDai(address usr, uint256 wad) external;
}
