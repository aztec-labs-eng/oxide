// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";

enum Direction {
  In,
  Out
}

enum Conversion {
  None,
  DaiUsds,
  Psm,
  UniswapV3
}

struct PositionRoute {
  IERC20 mainAsset;
  IERC4626 vault;
  Conversion conversion;
  address converter;
}
