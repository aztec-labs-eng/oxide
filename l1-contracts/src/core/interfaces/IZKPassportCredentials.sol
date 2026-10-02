// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IZKPassportCredentials {
  function balanceOf(address account, uint256 id) external view returns (uint256);
}
