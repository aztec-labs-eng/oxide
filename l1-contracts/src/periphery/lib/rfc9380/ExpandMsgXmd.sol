// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

error InvalidDst(uint256 length);
error OutputTooLong(uint256 lenInBytes);

library ExpandMsgXmd {
  uint256 private constant B_IN_BYTES = 32;
  uint256 private constant S_IN_BYTES = 64;

  function expand(bytes memory message, bytes memory dst, uint256 lenInBytes) internal pure returns (bytes memory) {
    if (dst.length == 0 || dst.length > 255) revert InvalidDst(dst.length);
    uint256 ell = (lenInBytes + B_IN_BYTES - 1) / B_IN_BYTES;
    if (ell > 255) revert OutputTooLong(lenInBytes);

    uint256 dstLen = dst.length;
    uint256 tailOffset = S_IN_BYTES + message.length;
    bytes memory head = new bytes(tailOffset + 3 + dstLen + 1);
    assembly ("memory-safe") {
      let ptr := add(head, 32)
      mcopy(add(ptr, S_IN_BYTES), add(message, 32), mload(message))
      let tail := add(ptr, tailOffset)
      mstore8(tail, shr(8, lenInBytes))
      mstore8(add(tail, 1), lenInBytes)
      mcopy(add(tail, 3), add(dst, 32), dstLen)
      mstore8(add(tail, add(3, dstLen)), dstLen)
    }
    bytes32 b0 = sha256(head);

    bytes memory block_ = new bytes(32 + 1 + dstLen + 1);
    assembly ("memory-safe") {
      let ptr := add(block_, 32)
      mstore(ptr, b0)
      mstore8(add(ptr, 32), 1)
      mcopy(add(ptr, 33), add(dst, 32), dstLen)
      mstore8(add(ptr, add(33, dstLen)), dstLen)
    }
    bytes32 bi = sha256(block_);

    bytes memory out = new bytes(lenInBytes);
    _copy(out, bi, 0, lenInBytes);
    for (uint256 i = 2; i <= ell; i++) {
      bytes32 chained = b0 ^ bi;
      assembly ("memory-safe") {
        mstore(add(block_, 32), chained)
        mstore8(add(block_, 64), i)
      }
      bi = sha256(block_);
      _copy(out, bi, (i - 1) * B_IN_BYTES, lenInBytes);
    }
    return out;
  }

  function _copy(bytes memory out, bytes32 word, uint256 offset, uint256 lenInBytes) private pure {
    uint256 remaining = lenInBytes - offset;
    if (remaining >= B_IN_BYTES) {
      assembly ("memory-safe") {
        mstore(add(add(out, 32), offset), word)
      }
      return;
    }
    for (uint256 i = 0; i < remaining; i++) {
      out[offset + i] = word[i];
    }
  }
}
