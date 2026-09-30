// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {IDaiUsds} from "@periphery/experiments/sky/interfaces/IDaiUsds.sol";

struct SkyRoute {
  IERC20 dai;
  IERC20 usds;
  IERC4626 sUsds;
  IDaiUsds daiUsds;
}

uint8 constant SKY_ROUTE_STAKE = 0;
uint8 constant SKY_ROUTE_UNSTAKE = 1;
