// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ERC20} from "@oz/token/ERC20/ERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ERC4626} from "@oz/token/ERC20/extensions/ERC4626.sol";

contract MockStakeVault is ERC4626 {
  constructor(IERC20 _asset) ERC20("Staked AZTEC", "stAZTEC") ERC4626(_asset) {}
}
