// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract MockPortal {
  IERC20 public immutable UNDERLYING;

  constructor(IERC20 _underlying) {
    UNDERLYING = _underlying;
  }
}
