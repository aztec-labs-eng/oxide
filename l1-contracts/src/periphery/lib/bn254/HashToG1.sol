// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ExpandMsgXmd} from "../rfc9380/ExpandMsgXmd.sol";
import {Fp, P, requireCanonicalFp} from "./Fp.sol";

/// @dev The square root of `g(x3)` does not exist, which the Shallue-van de Woestijne map forbids.
error MapToCurveFailed(uint256 u);
/// @dev The two mapped points cancelled, so the hash produced the point at infinity.
error HashedToInfinity();
/// @dev The `0x06` BN254 addition precompile call failed.
error EcAddFailed();

/**
 * @title RFC 9380 Hash to BN254 G1.
 * @notice Maps an arbitrary message to a uniformly distributed point of BN254 G1.
 * byte-identical with gnark-crypto v0.21.0 `bn254.HashToG1` in `ecc/bn254/hash_to_g1.go`
 */
library HashToG1 {
  /// @dev The `b` coefficient of `E/Fp: y^2 = x^3 + 3`.
  uint256 private constant B = 3;

  /// @dev `Z`, the Shallue-van de Woestijne param.
  uint256 private constant Z = 1;
  /// @dev `c1 = g(Z)`.
  uint256 private constant C1 = 4;
  /// @dev `c2 = -Z / 2`.
  uint256 private constant C2 = 0x183227397098d014dc2822db40c0ac2ecbc0b548b438e5469e10460b6c3e7ea3;
  /// @dev `c3 = sqrt(-g(Z) * (3 * Z^2 + 4 * A))`, the root whose `sgn0` is zero.
  uint256 private constant C3 = 0x16789af3a83522eb353c98fc6b36d713d5d8d1cc5dffffffa;
  /// @dev `c4 = -4 * g(Z) / (3 * Z^2 + 4 * A)`.
  uint256 private constant C4 = 0x10216f7ba065e00de81ac1e7808072c9dd2b2385cd7b438469602eb24829a9bd;

  /// @dev `2^256 mod P`, which folds the high half of a 48-byte `OS2IP` value into the field.
  uint256 private constant TWO_256_MOD_P = 0x0e0a77c19a07df2f666ea36f7879462c0a78eb28f5c70b3dd35d438dc58f0d9d;

  /// @dev RFC 9380 `L` for BN254: `ceil((ceil(log2(P)) + k) / 8)` at `k = 128`.
  uint256 private constant L = 48;

  /// @notice Hash `message` to a point of G1 under `dst`.
  function hashToG1(bytes memory message, bytes memory dst) public view returns (uint256[2] memory) {
    (uint256 u0, uint256 u1) = hashToField(message, dst);
    uint256[2] memory q0 = mapToCurve(u0);
    uint256[2] memory q1 = mapToCurve(u1);
    uint256[2] memory p = _ecAdd(q0, q1);
    if (p[0] == 0 && p[1] == 0) revert HashedToInfinity();
    return p;
  }

  /// @notice Expand `message` into the two field elements the random-oracle suite maps.
  function hashToField(bytes memory message, bytes memory dst) internal pure returns (uint256, uint256) {
    bytes memory uniform = ExpandMsgXmd.expand(message, dst, 2 * L);
    return (_reduce(uniform, 0), _reduce(uniform, L));
  }

  /**
   * @notice Map a field element to a point of the curve.
   * @dev RFC 9380 Appendix F.1.
   */
  function mapToCurve(uint256 u) internal view returns (uint256[2] memory) {
    requireCanonicalFp(u);

    uint256 tv1 = mulmod(mulmod(u, u, P), C1, P);
    uint256 tv2 = addmod(1, tv1, P);
    tv1 = addmod(1, P - tv1, P);
    uint256 tv3 = Fp.inv0(mulmod(tv1, tv2, P));
    uint256 tv4 = mulmod(mulmod(mulmod(u, tv1, P), tv3, P), C3, P);

    uint256 x = addmod(C2, P - tv4, P);
    (uint256 y, bool isSquare) = Fp.sqrt(_g(x));
    if (!isSquare) {
      x = addmod(C2, tv4, P);
      (y, isSquare) = Fp.sqrt(_g(x));
    }
    if (!isSquare) {
      uint256 t = mulmod(mulmod(tv2, tv2, P), tv3, P);
      x = addmod(Z, mulmod(mulmod(t, t, P), C4, P), P);
      (y, isSquare) = Fp.sqrt(_g(x));
      if (!isSquare) revert MapToCurveFailed(u);
    }

    if (u % 2 != y % 2) y = P - y;
    return [x, y];
  }

  /// @dev `g(x) = x^3 + 3`, the right-hand side of the curve equation.
  function _g(uint256 x) private pure returns (uint256) {
    return addmod(mulmod(mulmod(x, x, P), x, P), B, P);
  }

  /// @dev Reduce 48-byte BE value to base field starting from &MEMORY[uniform + offset]
  function _reduce(bytes memory uniform, uint256 offset) private pure returns (uint256) {
    uint256 hi;
    uint256 lo;
    assembly ("memory-safe") {
      // Obscure pointer math
      // value is 48 * 8 = 384 bits
      // value = hi * 2^256 + lo, where hi < 2^128 & lo < 2^256
      // value % P = (hi * TWO_256_MOD_P + lo) % P

      // skip `bytes` prefix
      let uniform_start := add(uniform, 32)
      let ptr := add(uniform_start, offset)
      // Read 32 bytes, drop bytes that belongs to `lo`
      hi := shr(128, mload(ptr))
      lo := mload(add(ptr, 16))
    }
    return addmod(mulmod(hi, TWO_256_MOD_P, P), lo, P);
  }

  /// @dev Add two G1 points with the `0x06` precompile, which handles the doubling and cancelling cases.
  function _ecAdd(uint256[2] memory a, uint256[2] memory b) private view returns (uint256[2] memory result) {
    bool ok;
    assembly ("memory-safe") {
      let ptr := mload(0x40)
      mstore(ptr, mload(a))
      mstore(add(ptr, 0x20), mload(add(a, 0x20)))
      mstore(add(ptr, 0x40), mload(b))
      mstore(add(ptr, 0x60), mload(add(b, 0x20)))
      ok := staticcall(gas(), 0x06, ptr, 0x80, result, 0x40)
    }
    if (!ok) revert EcAddFailed();
  }
}
