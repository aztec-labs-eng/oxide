// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideConstants} from "@generated/OxideConstants.gen.sol";

library Secp256k1 {
  uint256 internal constant P = (uint256(OxideConstants.K1_P_HI) << 128) | uint256(OxideConstants.K1_P_LO);
  uint256 internal constant N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);

  function isOnCurve(uint256 _x, uint256 _y) internal pure returns (bool) {
    if (_x >= P || _y >= P) {
      return false;
    }
    return mulmod(_y, _y, P) == addmod(mulmod(_x, mulmod(_x, _x, P), P), 7, P);
  }
}
