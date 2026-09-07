// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {P, R, requireCanonicalFr} from "../bn254/Fp.sol";
import {Pairing} from "../bn254/Pairing.sol";
import {HashToScalar} from "../rfc9380/HashToScalar.sol";

/// @dev The proof context is not exactly `Dleq.CTX_BYTES` bytes.
error InvalidContextLength(uint256 length);
/// @dev A reconstructed commitment `[z]g1 - [c]X` is the point at infinity.
error CommitmentAtInfinity();
/// @dev The recomputed challenge does not equal `c`.
error InvalidDleqProof();
/// @dev The `BN254_ADD` addition or `BN254_MUL` multiplication precompile call failed.
error EcOpFailed();

/**
 * @title Chaum-Pedersen DLEQ verifier over BN254 G1.
 * @notice Verifies that `V = [a]P` for the `a` behind `A1 = [a]g1`, from the proof `(c, z)` bound to `ctx`.
 * @dev Chaum, Pedersen, "Wallet Databases with Observers", CRYPTO 1992, made non-interactive with the
 * Fiat-Shamir challenge `hash_to_scalar(ctx || g1(T1') || g1(T2'), r, dst)`. The TS reference and prover are
 * yarn-project/resolver-lib/src/dleq.ts.
 *
 * `A1` is the resolver's registered G1 key
 * `P = HashToG1(msg)`
 * `V = [a]P` next to `(c, z)`.
 * `c` = hash_to_scalar(ctx || g1(T1') || g1(T2'))
 * `z` = t + c*a
 *
 * The prover commits to a nonce `t` with `T1 = [t]g1` and `T2 = [t]P`, and answers the challenge `c` with
 * `z = t + c*a`. Only `(c, z)` travels, so the verifier rebuilds the commitments:
 *
 *   T1' = [z]g1 - [c]A1 = [t]g1
 *   T2' = [z]P  - [c]V  = [t]P
 *
 * The identities on the right hold iff `V` and `A1` share the scalar `a`. The verifier recomputes the challenge over
 * accepts only if it equals `c`.
 *
 * `verify` rejects a wrong context length, a non-canonical `c` or `z`, and an invalid or infinity `A1`, `P` or
 * `V` before it hashes. It also rejects an infinity `T1'` or `T2'`, which `c = z = 0` produces.
 *
 * `ctx` and `P` are constructed by the main verifier contract.
 */
library Dleq {
  /// @dev The exact context length: chainId, registry, node, g1(A1), g2(B2), g1(P), g1(V), day, nonce, SIPA.
  uint256 internal constant CTX_BYTES = 432;

  /// @dev The BN254 G1 generator, `g1`.
  uint256 private constant G1_X = 1;
  uint256 private constant G1_Y = 2;

  /// @dev The EIP-196 BN254 G1 addition precompile.
  uint256 private constant BN254_ADD = 0x06;
  /// @dev The EIP-196 BN254 G1 scalar multiplication precompile.
  uint256 private constant BN254_MUL = 0x07;

  /// @notice Reverts unless `(c, z)` proves `log_g1(a1) = log_p(v)` for the challenge bound to `ctx` and `dst`.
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

  /// @dev `[z](baseX, baseY) - [c](pointX, pointY)`, rejecting an infinity result.
  function _commitment(uint256 baseX, uint256 baseY, uint256 z, uint256 pointX, uint256 pointY, uint256 c)
    private
    view
    returns (uint256, uint256)
  {
    (uint256 lx, uint256 ly) = _ecMul(baseX, baseY, z);
    (uint256 rx, uint256 ry) = _ecMul(pointX, pointY, c);
    // G1 has odd prime order, so `y = 0` only encodes infinity and negation is `(x, P - y)` otherwise.
    (uint256 x, uint256 y) = _ecAdd(lx, ly, rx, ry == 0 ? 0 : P - ry);
    if (x == 0 && y == 0) revert CommitmentAtInfinity();
    return (x, y);
  }

  /// @dev `[k](x, y)` with the `BN254_MUL` precompile, which accepts `k = 0` and returns `(0, 0)` for infinity.
  function _ecMul(uint256 x, uint256 y, uint256 k) private view returns (uint256, uint256) {
    uint256[3] memory input = [x, y, k];
    uint256[2] memory out;
    bool ok;
    assembly ("memory-safe") {
      ok := staticcall(gas(), BN254_MUL, input, /* argsSize = */ 0x60, out, /* retSize = */ 0x40)
    }
    if (!ok) revert EcOpFailed();
    return (out[0], out[1]);
  }

  function _ecAdd(uint256 ax, uint256 ay, uint256 bx, uint256 by) private view returns (uint256, uint256) {
    uint256[4] memory input = [ax, ay, bx, by];
    uint256[2] memory out;
    bool ok;
    assembly ("memory-safe") {
      ok := staticcall(gas(), BN254_ADD, input, /* argsSize = */ 0x80, out, /* retSize = */ 0x40)
    }
    if (!ok) revert EcOpFailed();
    return (out[0], out[1]);
  }
}
