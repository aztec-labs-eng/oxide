// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

contract Excluded {
  uint256 public value;

  function set(uint256 x) external {
    value = x;
  }
}
