// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideAccount} from "./OxideAccount.sol";

struct R1Install {
  OxideAccount.AuthKeyEntry[] keys;
  bytes signature;
}
