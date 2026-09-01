// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ExpandMsgXmd} from "./ExpandMsgXmd.sol";

/**
 * @title RFC 9380 `hash_to_field` over one prime modulus, with `m = 1`, `k = 128`, `L = 48`, `count = 1`.
 * @notice Derives one integer in `[0, q - 1]` from a message and a domain separation tag.
 * byte-identical with `hash_to_field` of noble-curves 1.9.7, whose derived `L` is 48 for a 249- to 256-bit `q`.
 */
library HashToScalar {
  /// @dev RFC 9380 `L = ceil((ceil(log2(q)) + k) / 8)` at `k = 128`, for a 249- to 256-bit `q`.
  uint256 private constant L = 48;

  function hashToScalar(bytes memory message, bytes memory dst, uint256 q) internal pure returns (uint256) {
    bytes memory uniform = ExpandMsgXmd.expand(message, dst, L);
    uint256 hi;
    uint256 lo;
    assembly ("memory-safe") {
      hi := shr(128, mload(add(uniform, 32)))
      lo := mload(add(uniform, 48))
    }
    // OS2IP of the 48 bytes is `hi * 2^256 + lo`, and `2^256 mod q` is `(uint256.max mod q) + 1` for odd `q`.
    unchecked {
      return addmod(mulmod(hi, (type(uint256).max % q) + 1, q), lo % q, q);
    }
  }
}
