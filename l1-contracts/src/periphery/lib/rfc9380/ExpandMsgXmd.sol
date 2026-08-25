// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev The domain separation tag is empty or longer than 255 bytes.
error InvalidDst(uint256 length);
/// @dev The requested output length needs more than 255 SHA-256 blocks.
error OutputTooLong(uint256 lenInBytes);
/// @dev The `0x02` SHA-256 precompile call failed.
error Sha256Failed();

/**
 * @title RFC 9380 `expand_message_xmd`, instantiated with SHA-256.
 * @notice Expands a message and a domain separation tag into `lenInBytes` uniform bytes.
 * @dev Byte for byte compatible with `ExpandMsgXmd` in gnark-crypto v0.21.0 `field/hash/hashutils.go`, which is
 * the implementation SIPA v2 pins. Both hash-to-curve and the two scalar derivations use this function; only the
 * tag and the output length differ.
 *
 * RFC 9380 hashes a tag longer than 255 bytes instead of rejecting it. gnark rejects it, so this rejects it too;
 * every SIPA tag is well under the bound. See https://www.rfc-editor.org/rfc/rfc9380.html#name-expand_message_xmd.
 */
library ExpandMsgXmd {
  /// @dev SHA-256 digest size, RFC 9380 `b_in_bytes`.
  uint256 private constant B_IN_BYTES = 32;
  /// @dev SHA-256 block size, RFC 9380 `s_in_bytes`.
  uint256 private constant S_IN_BYTES = 64;

  function expand(bytes memory message, bytes memory dst, uint256 lenInBytes) internal view returns (bytes memory) {
    if (dst.length == 0 || dst.length > 255) revert InvalidDst(dst.length);
    uint256 ell = (lenInBytes + B_IN_BYTES - 1) / B_IN_BYTES;
    if (ell > 255) revert OutputTooLong(lenInBytes);

    // `b0` hashes `Z_pad || message || l_i_b_str || I2OSP(0, 1) || DST || I2OSP(len(DST), 1)`. The preimage is
    // laid out byte by byte, rather than through `abi.encodePacked`, so a reviewer can check it against the RFC.
    uint256 dstLen = dst.length;
    uint256 tailOffset = S_IN_BYTES + message.length;
    bytes memory head = new bytes(tailOffset + 3 + dstLen + 1);
    assembly ("memory-safe") {
      let ptr := add(head, 32)
      mcopy(add(ptr, S_IN_BYTES), add(message, 32), mload(message))
      let tail := add(ptr, tailOffset)
      // `l_i_b_str || I2OSP(0, 1)`, the three bytes between the message and the tag. The `ell` check above
      // bounds `lenInBytes` at 8160, so two bytes hold it.
      mstore8(tail, shr(8, lenInBytes))
      mstore8(add(tail, 1), lenInBytes)
      mcopy(add(tail, 3), add(dst, 32), dstLen)
      mstore8(add(tail, add(3, dstLen)), dstLen)
    }
    bytes32 b0 = _sha256(head);

    // Every later block hashes `32 || i || DST || I2OSP(len(DST), 1)`, so one buffer serves the whole chain.
    bytes memory block_ = new bytes(32 + 1 + dstLen + 1);
    assembly ("memory-safe") {
      let ptr := add(block_, 32)
      mstore(ptr, b0)
      mstore8(add(ptr, 32), 1)
      mcopy(add(ptr, 33), add(dst, 32), dstLen)
      mstore8(add(ptr, add(33, dstLen)), dstLen)
    }
    bytes32 bi = _sha256(block_);

    bytes memory out = new bytes(lenInBytes);
    _copy(out, bi, 0, lenInBytes);
    for (uint256 i = 2; i <= ell; i++) {
      bytes32 chained = b0 ^ bi;
      assembly ("memory-safe") {
        mstore(add(block_, 32), chained)
        mstore8(add(block_, 64), i)
      }
      bi = _sha256(block_);
      _copy(out, bi, (i - 1) * B_IN_BYTES, lenInBytes);
    }
    return out;
  }

  /// @dev Write `word` at `offset` in `out`, truncated to `lenInBytes` so a partial final block never overruns.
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

  function _sha256(bytes memory input) private view returns (bytes32 digest) {
    bool ok;
    assembly ("memory-safe") {
      let ptr := mload(0x40)
      ok := staticcall(gas(), 0x02, add(input, 32), mload(input), ptr, 0x20)
      digest := mload(ptr)
    }
    if (!ok) revert Sha256Failed();
  }
}
