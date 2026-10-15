// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

contract MockToken {
  function decimals() external pure returns (uint8) { return 18; }
}

contract MockRegistry {
  uint256 public marker = 1;
}

contract MockFeed {
  function decimals() external pure returns (uint8) { return 8; }
}

contract MockExecutor {
  uint256 public marker = 2;
}

contract MockPortal {
  address public immutable UNDERLYING;
  uint256 public immutable ROLLUP_VERSION;
  bool public $initialized = true;

  constructor(address underlying, uint256 rollupVersion) {
    UNDERLYING = underlying;
    ROLLUP_VERSION = rollupVersion;
  }
}
