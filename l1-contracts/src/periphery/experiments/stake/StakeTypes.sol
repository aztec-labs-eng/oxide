// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IStakeSwapper} from "@periphery/experiments/stake/interfaces/IStakeSwapper.sol";

struct StakeRoute {
  IERC20 dai;
  IERC4626 vault;
  IStakeSwapper buySwapper;
  IStakeSwapper sellSwapper;
  IOxidePortal daiPortal;
}

uint8 constant STAKE_ROUTE_STAKE = 0;
uint8 constant STAKE_ROUTE_UNSTAKE = 1;
