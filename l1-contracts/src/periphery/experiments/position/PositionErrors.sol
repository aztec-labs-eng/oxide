// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Conversion} from "@periphery/experiments/position/PositionTypes.sol";

library PositionErrors {
  error PositionEscrow__ZeroRoute();
  error PositionEscrow__UnsupportedConversion(Conversion conversion);
  error PositionEscrow__ConverterMismatch();
  error PositionEscrow__VaultAssetMismatch();
  error PositionEscrow__MainPortalUnderlyingMismatch();
  error PositionEscrow__PositionPortalUnderlyingMismatch();
  error PositionEscrow__NothingToMove();
}
