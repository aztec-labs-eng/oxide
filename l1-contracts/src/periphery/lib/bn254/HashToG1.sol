// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ExpandMsgXmd} from "../rfc9380/ExpandMsgXmd.sol";
import {Fp, P, requireCanonicalFp} from "./Fp.sol";

error MapToCurveFailed(uint256 u);
error HashedToInfinity();
error EcAddFailed();

library HashToG1 {
  uint256 private constant B = 3;

  uint256 private constant Z = 1;
  uint256 private constant C1 = 4;
  uint256 private constant C2 = 0x183227397098d014dc2822db40c0ac2ecbc0b548b438e5469e10460b6c3e7ea3;
  uint256 private constant C3 = 0x16789af3a83522eb353c98fc6b36d713d5d8d1cc5dffffffa;
  uint256 private constant C4 = 0x10216f7ba065e00de81ac1e7808072c9dd2b2385cd7b438469602eb24829a9bd;

  uint256 private constant TWO_256_MOD_P = 0x0e0a77c19a07df2f666ea36f7879462c0a78eb28f5c70b3dd35d438dc58f0d9d;

  uint256 private constant L = 48;

  function hashToG1(bytes memory message, bytes memory dst) public view returns (uint256[2] memory) {
    (uint256 u0, uint256 u1) = hashToField(message, dst);
    uint256[2] memory q0 = mapToCurve(u0);
    uint256[2] memory q1 = mapToCurve(u1);
    uint256[2] memory p = _ecAdd(q0, q1);
    if (p[0] == 0 && p[1] == 0) revert HashedToInfinity();
    return p;
  }

  function hashToField(bytes memory message, bytes memory dst) internal pure returns (uint256, uint256) {
    bytes memory uniform = ExpandMsgXmd.expand(message, dst, 2 * L);
    return (_reduce(uniform, 0), _reduce(uniform, L));
  }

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

  function _g(uint256 x) private pure returns (uint256) {
    return addmod(mulmod(mulmod(x, x, P), x, P), B, P);
  }

  function _reduce(bytes memory uniform, uint256 offset) private pure returns (uint256) {
    uint256 hi;
    uint256 lo;
    assembly ("memory-safe") {
      let uniform_start := add(uniform, 32)
      let ptr := add(uniform_start, offset)
      hi := shr(128, mload(ptr))
      lo := mload(add(ptr, 16))
    }
    return addmod(mulmod(hi, TWO_256_MOD_P, P), lo, P);
  }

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
