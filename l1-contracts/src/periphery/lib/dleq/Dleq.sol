// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {P, R, requireCanonicalFr} from "../bn254/Fp.sol";
import {Pairing} from "../bn254/Pairing.sol";
import {HashToScalar} from "../rfc9380/HashToScalar.sol";

error InvalidContextLength(uint256 length);
error CommitmentAtInfinity();
error InvalidDleqProof();
error EcOpFailed();

library Dleq {
  uint256 internal constant CTX_BYTES = 432;

  uint256 private constant G1_X = 1;
  uint256 private constant G1_Y = 2;

  uint256 private constant BN254_ADD = 0x06;
  uint256 private constant BN254_MUL = 0x07;

  function verify(
    bytes memory ctx,
    uint256[2] memory a1,
    uint256[2] memory p,
    uint256[2] memory v,
    uint256 c,
    uint256 z,
    bytes memory dst
  ) internal view {
    if (ctx.length != CTX_BYTES) revert InvalidContextLength(ctx.length);
    requireCanonicalFr(c);
    requireCanonicalFr(z);
    Pairing.requireG1(a1);
    Pairing.requireG1(p);
    Pairing.requireG1(v);

    (uint256 t1x, uint256 t1y) = _commitment(G1_X, G1_Y, z, a1[0], a1[1], c);
    (uint256 t2x, uint256 t2y) = _commitment(p[0], p[1], z, v[0], v[1], c);
    if (HashToScalar.hashToScalar(bytes.concat(ctx, abi.encode(t1x, t1y, t2x, t2y)), dst, R) != c) {
      revert InvalidDleqProof();
    }
  }

  function _commitment(uint256 baseX, uint256 baseY, uint256 z, uint256 pointX, uint256 pointY, uint256 c)
    private
    view
    returns (uint256, uint256)
  {
    (uint256 lx, uint256 ly) = _ecMul(baseX, baseY, z);
    (uint256 rx, uint256 ry) = _ecMul(pointX, pointY, c);
    (uint256 x, uint256 y) = _ecAdd(lx, ly, rx, ry == 0 ? 0 : P - ry);
    if (x == 0 && y == 0) revert CommitmentAtInfinity();
    return (x, y);
  }

  function _ecMul(uint256 x, uint256 y, uint256 k) private view returns (uint256, uint256) {
    uint256[3] memory input = [x, y, k];
    uint256[2] memory out;
    bool ok;
    assembly ("memory-safe") {
      ok := staticcall(gas(), BN254_MUL, input, 0x60, out, 0x40)
    }
    if (!ok) revert EcOpFailed();
    return (out[0], out[1]);
  }

  function _ecAdd(uint256 ax, uint256 ay, uint256 bx, uint256 by) private view returns (uint256, uint256) {
    uint256[4] memory input = [ax, ay, bx, by];
    uint256[2] memory out;
    bool ok;
    assembly ("memory-safe") {
      ok := staticcall(gas(), BN254_ADD, input, 0x80, out, 0x40)
    }
    if (!ok) revert EcOpFailed();
    return (out[0], out[1]);
  }
}
