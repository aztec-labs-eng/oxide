// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ExpandMsgXmd} from "./ExpandMsgXmd.sol";

library HashToScalar {
  uint256 private constant L = 48;

  function hashToScalar(bytes memory message, bytes memory dst, uint256 q) internal pure returns (uint256) {
    bytes memory uniform = ExpandMsgXmd.expand(message, dst, L);
    uint256 hi;
    uint256 lo;
    assembly ("memory-safe") {
      hi := shr(128, mload(add(uniform, 32)))
      lo := mload(add(uniform, 48))
    }
    unchecked {
      return addmod(mulmod(hi, (type(uint256).max % q) + 1, q), lo % q, q);
    }
  }
}
