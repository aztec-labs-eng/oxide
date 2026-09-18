// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

contract MockPortal {
  IERC20 public immutable UNDERLYING;

  uint256 internal version;

  constructor(IERC20 _underlying, uint256 _version) {
    UNDERLYING = _underlying;
    version = _version;
  }

  function setRollupVersion(uint256 _version) external {
    version = _version;
  }

  function ROLLUP_VERSION() external view returns (uint256) {
    return version;
  }
}
