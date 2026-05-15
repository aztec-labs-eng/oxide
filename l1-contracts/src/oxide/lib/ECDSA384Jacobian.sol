// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {U384} from "@solarity/libs/crypto/ECDSA384.sol";
import {MemoryUtils} from "@solarity/libs/utils/MemoryUtils.sol";

/**
 * @notice P-384 ECDSA verifier using Jacobian projective coordinates.
 *
 * @dev Alternative to solarity's affine ECDSA384.verify for short Weierstrass curves with
 *      a = -3 mod p (NIST P-384 qualifies). Mirrors the same Strauss-Shamir + 6-bit window scalar
 *      multiplication structure but maintains the running sum in Jacobian (X : Y : Z) representing
 *      affine (X/Z^2, Y/Z^3). The point is to avoid a modular inversion per point op — under
 *      EIP-7883 (osaka modexp repricing) a single 384-bit modinv via Fermat costs ~147k gas, so
 *      the affine variant's per-window cost explodes there. Jacobian collapses inversions to one
 *      at the very end.
 *
 *      Trade-off vs affine: ~16 modexp/modmul per general add (vs 1 inv + ~5 modmul). Cheap under
 *      cancun where inv ≈ 5k gas; large win under osaka where inv ≈ 147k gas.
 *
 *      The precompute table is stored in Jacobian (no batch inversion) for code simplicity.
 *      An affine-table variant would cut the per-window add from ~16 to ~11 modexp at the cost
 *      of ~150k one-time batch-inv; left as future optimization.
 */
library ECDSA384Jacobian {
    using U384 for *;
    using MemoryUtils for *;

    struct Parameters {
        bytes a;
        bytes b;
        bytes gx;
        bytes gy;
        bytes p;
        bytes n;
        bytes lowSmax;
    }

    struct _Parameters {
        uint256 a;
        uint256 b;
        uint256 gx;
        uint256 gy;
        uint256 p;
        uint256 n;
        uint256 lowSmax;
    }

    struct _Inputs {
        uint256 r;
        uint256 s;
        uint256 x;
        uint256 y;
    }

    // Jacobian point — each field is a U384 handler (pointer into memory).
    struct Pt {
        uint256 X;
        uint256 Y;
        uint256 Z;
    }

    function verify(
        Parameters memory curveParams_,
        bytes memory hashedMessage_,
        bytes memory signature_,
        bytes memory pubKey_
    ) internal view returns (bool) {
        unchecked {
            _Inputs memory inputs_;
            (inputs_.r, inputs_.s) = U384.init2(signature_);
            (inputs_.x, inputs_.y) = U384.init2(pubKey_);

            _Parameters memory params_ = _Parameters({
                a: curveParams_.a.init(),
                b: curveParams_.b.init(),
                gx: curveParams_.gx.init(),
                gy: curveParams_.gy.init(),
                p: curveParams_.p.init(),
                n: curveParams_.n.init(),
                lowSmax: curveParams_.lowSmax.init()
            });

            uint256 callP = U384.initCall(params_.p);

            if (
                U384.eqInteger(inputs_.r, 0) || U384.cmp(inputs_.r, params_.n) >= 0
                    || U384.eqInteger(inputs_.s, 0) || U384.cmp(inputs_.s, params_.lowSmax) > 0
            ) {
                return false;
            }

            if (!_isOnCurve(callP, params_.p, params_.a, params_.b, inputs_.x, inputs_.y)) {
                return false;
            }

            // pad hash to 48 bytes
            {
                uint256 hLen = hashedMessage_.length;
                if (hLen < 48) {
                    bytes memory tmp_ = new bytes(48);
                    MemoryUtils.unsafeCopy(hashedMessage_.getDataPointer(), tmp_.getDataPointer() + 48 - hLen, hLen);
                    hashedMessage_ = tmp_;
                }
            }

            // scalar1 = h * s^-1 mod n;  scalar2 = r * s^-1 mod n
            uint256 callN = U384.initCall(params_.n);
            uint256 scalar1 = U384.moddiv(callN, hashedMessage_.init(), inputs_.s, params_.n);
            uint256 scalar2 = U384.moddiv(callN, inputs_.r, inputs_.s, params_.n);

            Pt memory R = _doubleScalarMul(callP, params_, inputs_, scalar1, scalar2);

            if (U384.eqInteger(R.Z, 0)) {
                return false;
            }

            uint256 zInv = U384.modinv(callP, R.Z, params_.p);
            uint256 zInv2 = U384.modexp(callP, zInv, 2);
            uint256 xAff = U384.modmul(callP, R.X, zInv2);

            U384.modAssign(callN, xAff, params_.n);
            return U384.eq(xAff, inputs_.r);
        }
    }

    // ─────────────────────────────────────────────────────────────────────────────────────
    // Affine on-curve check (one-time; identical to solarity's).
    // ─────────────────────────────────────────────────────────────────────────────────────

    function _isOnCurve(uint256 call, uint256 p, uint256 a, uint256 b, uint256 x, uint256 y)
        private
        view
        returns (bool)
    {
        unchecked {
            if (U384.eqInteger(x, 0) || U384.eq(x, p) || U384.eqInteger(y, 0) || U384.eq(y, p)) {
                return false;
            }

            uint256 LHS = U384.modexp(call, y, 2);
            uint256 RHS = U384.modexp(call, x, 3);

            if (!U384.eqInteger(a, 0)) {
                RHS = U384.modadd(RHS, U384.modmul(call, x, a), p);
            }

            if (!U384.eqInteger(b, 0)) {
                RHS = U384.modadd(RHS, b, p);
            }

            return U384.eq(LHS, RHS);
        }
    }

    // ─────────────────────────────────────────────────────────────────────────────────────
    // Strauss-Shamir double scalar multiplication: scalar1*G + scalar2*H. Mirrors solarity's
    // loop layout (single-bit first-window, then 3-bit windows over the hi/lo scalar halves)
    // but operates in Jacobian.
    // ─────────────────────────────────────────────────────────────────────────────────────

    function _doubleScalarMul(
        uint256 call,
        _Parameters memory params,
        _Inputs memory inputs,
        uint256 scalar1,
        uint256 scalar2
    ) private view returns (Pt memory R) {
        unchecked {
            uint256[2][64] memory points =
                _precomputeAffineTable(call, params.p, params.gx, params.gy, inputs.x, inputs.y);

            R = Pt({X: U384.init(0), Y: U384.init(1), Z: U384.init(0)});

            _scalarLoopHi(call, params.p, points, R, scalar1, scalar2);
            _scalarLoopLo(call, params.p, points, R, scalar1, scalar2);
        }
    }

    function _scalarLoopHi(
        uint256 call,
        uint256 p,
        uint256[2][64] memory points,
        Pt memory R,
        uint256 scalar1,
        uint256 scalar2
    ) private view {
        unchecked {
            uint256 s1;
            uint256 s2;
            assembly {
                s1 := mload(scalar1)
                s2 := mload(scalar2)
            }

            _doubleJ(call, p, R);

            uint256 mask = ((s1 >> 183) << 3) | (s2 >> 183);
            if (mask != 0) {
                _addMixedJ(call, p, R, points[mask][0], points[mask][1]);
            }

            for (uint256 word = 4; word <= 184; word += 3) {
                _doubleJ(call, p, R);
                _doubleJ(call, p, R);
                _doubleJ(call, p, R);

                mask = (((s1 >> (184 - word)) & 0x07) << 3) | ((s2 >> (184 - word)) & 0x07);

                if (mask != 0) {
                    _addMixedJ(call, p, R, points[mask][0], points[mask][1]);
                }
            }
        }
    }

    function _scalarLoopLo(
        uint256 call,
        uint256 p,
        uint256[2][64] memory points,
        Pt memory R,
        uint256 scalar1,
        uint256 scalar2
    ) private view {
        unchecked {
            uint256 s1;
            uint256 s2;
            assembly {
                s1 := mload(add(scalar1, 0x20))
                s2 := mload(add(scalar2, 0x20))
            }

            _doubleJ(call, p, R);

            uint256 mask = ((s1 >> 255) << 3) | (s2 >> 255);
            if (mask != 0) {
                _addMixedJ(call, p, R, points[mask][0], points[mask][1]);
            }

            for (uint256 word = 4; word <= 256; word += 3) {
                _doubleJ(call, p, R);
                _doubleJ(call, p, R);
                _doubleJ(call, p, R);

                mask = (((s1 >> (256 - word)) & 0x07) << 3) | ((s2 >> (256 - word)) & 0x07);

                if (mask != 0) {
                    _addMixedJ(call, p, R, points[mask][0], points[mask][1]);
                }
            }
        }
    }

    // ─────────────────────────────────────────────────────────────────────────────────────
    // Precompute T[(i << 3) | j] = i*G + j*H, stored AFFINE (Z = 1 implicit).
    // Strategy: build in temporary Jacobian using cheap mixed adds (one operand is G or H,
    // already affine), then batch-invert all Z values (Montgomery's trick: one inv + ~2N
    // muls instead of N inversions) and convert each entry to affine (X*Z^-2, Y*Z^-3).
    // The main scalar loop can then use mixed adds throughout (~5 fewer modmul ops per add
    // than general Jacobian addition).
    // ─────────────────────────────────────────────────────────────────────────────────────

    function _precomputeAffineTable(
        uint256 call,
        uint256 p,
        uint256 gx,
        uint256 gy,
        uint256 hx,
        uint256 hy
    ) private view returns (uint256[2][64] memory points) {
        unchecked {
            Pt[64] memory jac;
            jac[0x01] = Pt({X: hx.copy(), Y: hy.copy(), Z: U384.init(1)});
            jac[0x08] = Pt({X: gx.copy(), Y: gy.copy(), Z: U384.init(1)});

            for (uint256 i = 0; i < 8; ++i) {
                for (uint256 j = 0; j < 8; ++j) {
                    if (i + j < 2) continue;
                    if ((i == 0 && j == 1) || (i == 1 && j == 0)) continue;

                    uint256 maskTo = (i << 3) | j;
                    uint256 maskFrom = i != 0 ? ((i - 1) << 3) | j : (i << 3) | (j - 1);

                    jac[maskTo] = Pt({
                        X: jac[maskFrom].X.copy(),
                        Y: jac[maskFrom].Y.copy(),
                        Z: jac[maskFrom].Z.copy()
                    });

                    if (i != 0) {
                        _addMixedJ(call, p, jac[maskTo], gx, gy);
                    } else {
                        _addMixedJ(call, p, jac[maskTo], hx, hy);
                    }
                }
            }

            // Batch-invert Z values across all 63 table entries with one modular inversion.
            //   forward:  prefix[k] = Z_1 · Z_2 · … · Z_k        (1 modmul each)
            //   pivot:    inv = prefix[63]^-1                     (1 modinv, the expensive op)
            //   backward: z_k^-1 = inv · prefix[k-1];  inv ← inv · Z_k
            // Mask 1 and 8 have Z = 1; including them in the product is harmless (a few wasted
            // muls but keeps the loop uniform).
            uint256[64] memory prefix;
            prefix[0] = U384.init(1);
            for (uint256 mask = 1; mask < 64; ++mask) {
                prefix[mask] = U384.modmul(call, prefix[mask - 1], jac[mask].Z);
            }

            uint256 inv = U384.modinv(call, prefix[63], p);

            for (uint256 k = 0; k < 63; ++k) {
                uint256 mask = 63 - k;
                uint256 zInv = U384.modmul(call, inv, prefix[mask - 1]);
                inv = U384.modmul(call, inv, jac[mask].Z);

                // Convert (X, Y, Z) → (X·Z^-2, Y·Z^-3).
                uint256 zInv2 = U384.modexp(call, zInv, 2);
                points[mask][0] = U384.modmul(call, jac[mask].X, zInv2);
                uint256 zInv3 = U384.modmul(call, zInv, zInv2);
                points[mask][1] = U384.modmul(call, jac[mask].Y, zInv3);
            }
        }
    }

    // ─────────────────────────────────────────────────────────────────────────────────────
    // Mixed Jacobian + affine addition: A (Jacobian) += B (affine, Z = 1 implicit).
    //   Z1Z1 = Az^2
    //   U2 = Bx·Z1Z1;  S2 = By·Az·Z1Z1
    //   H = U2 - Ax;  r = 2·(S2 - Ay)
    //   HH = H^2;  I = 4·HH;  J = H·I;  V = Ax·I
    //   X3 = r^2 - J - 2V
    //   Y3 = r·(V - X3) - 2·Ay·J
    //   Z3 = (Az + H)^2 - Z1Z1 - HH
    // 7 modmul + 4 modexp(_,2) = 11 mulops (vs 16 for general add).
    // ─────────────────────────────────────────────────────────────────────────────────────

    function _addMixedJ(uint256 call, uint256 p, Pt memory A, uint256 Bx, uint256 By) private view {
        unchecked {
            if (U384.eqInteger(A.Z, 0)) {
                A.X = Bx.copy();
                A.Y = By.copy();
                A.Z = U384.init(1);
                return;
            }

            //   s[0] = Z1Z1   s[1] = H   s[2] = r   s[3] = I   s[4] = J   s[5] = V
            uint256[6] memory s;

            s[0] = U384.modexp(call, A.Z, 2);

            {
                uint256 U2 = U384.modmul(call, Bx, s[0]);
                uint256 S2 = U384.modmul(call, By, A.Z);
                S2 = U384.modmul(call, S2, s[0]);

                if (U384.eq(U2, A.X)) {
                    if (U384.eq(S2, A.Y)) {
                        _doubleJ(call, p, A);
                        return;
                    }
                    A.X = U384.init(0);
                    A.Y = U384.init(1);
                    A.Z = U384.init(0);
                    return;
                }

                s[1] = U384.modsub(U2, A.X, p);
                s[2] = U384.modsub(S2, A.Y, p);
                U384.modaddAssign(s[2], s[2].copy(), p);
            }

            // I = (2H)^2;  J = H·I;  V = Ax·I.
            uint256 HH = U384.modexp(call, s[1], 2);
            s[3] = U384.modshl1(U384.modshl1(HH, p), p); // 4·HH
            s[4] = U384.modmul(call, s[1], s[3]);
            s[5] = U384.modmul(call, A.X, s[3]);

            // Z3 = (Az + H)^2 - Z1Z1 - HH (last reader of A.Z).
            {
                uint256 newZ = U384.modexp(call, U384.modadd(A.Z, s[1], p), 2);
                U384.modsubAssign(newZ, s[0], p);
                U384.modsubAssign(newZ, HH, p);
                A.Z = newZ;
            }

            // X3 = r^2 - J - 2V → A.X.
            {
                uint256 rSq = U384.modexp(call, s[2], 2);
                A.X = U384.modsub(rSq, s[4], p);
                U384.modsubAssign(A.X, U384.modshl1(s[5], p), p);
            }

            // Y3 = r·(V - X3) - 2·Ay·J. Capture 2·Ay·J BEFORE overwriting A.Y.
            {
                uint256 twoAyJ = U384.modshl1(U384.modmul(call, A.Y, s[4]), p);
                A.Y = U384.modmul(call, s[2], U384.modsub(s[5], A.X, p));
                U384.modsubAssign(A.Y, twoAyJ, p);
            }
        }
    }

    // ─────────────────────────────────────────────────────────────────────────────────────
    // In-place Jacobian doubling for short Weierstrass with a = -3.
    //   delta = Z^2;  gamma = Y^2;  beta = X*gamma
    //   alpha = 3 * (X - delta) * (X + delta)
    //   X' = alpha^2 - 8*beta
    //   Z' = (Y + Z)^2 - gamma - delta
    //   Y' = alpha * (4*beta - X') - 8 * gamma^2
    // ─────────────────────────────────────────────────────────────────────────────────────

    function _doubleJ(uint256 call, uint256 p, Pt memory P) private view {
        unchecked {
            if (U384.eqInteger(P.Z, 0)) {
                return;
            }
            if (U384.eqInteger(P.Y, 0)) {
                P.X = U384.init(0);
                P.Y = U384.init(1);
                P.Z = U384.init(0);
                return;
            }

            //   s[0] = delta = Z^2     s[1] = gamma = Y^2
            //   s[2] = alpha = 3*(X-δ)*(X+δ)     s[3] = 4*beta = 4*X*gamma     s[4] = newX
            uint256[5] memory s;

            s[0] = U384.modexp(call, P.Z, 2);
            s[1] = U384.modexp(call, P.Y, 2);

            // newZ = (Y+Z)^2 - gamma - delta. Compute and write back early — last use of P.Y, P.Z.
            {
                uint256 yPlusZSq = U384.modexp(call, U384.modadd(P.Y, P.Z, p), 2);
                U384.modsubAssign(yPlusZSq, s[1], p);
                U384.modsubAssign(yPlusZSq, s[0], p);
                P.Z = yPlusZSq;
            }

            // alpha = 3 * (X - delta) * (X + delta)
            {
                uint256 t1 = U384.modsub(P.X, s[0], p);
                uint256 t2 = U384.modadd(P.X, s[0], p);
                s[2] = U384.modmul(call, t1, t2);
                uint256 alphaCopy = s[2].copy();
                U384.modaddAssign(s[2], alphaCopy, p);
                U384.modaddAssign(s[2], alphaCopy, p);
            }

            // beta = X * gamma; precompute 4*beta (used twice) and stash in s[3].
            // newX = alpha^2 - 8*beta — write to s[4] (we still need original P.X? no, after beta).
            {
                uint256 beta = U384.modmul(call, P.X, s[1]);
                uint256 twoBeta = U384.modshl1(beta, p);
                s[3] = U384.modshl1(twoBeta, p); // 4*beta
                uint256 eightBeta = U384.modshl1(s[3], p);
                uint256 alphaSq = U384.modexp(call, s[2], 2);
                s[4] = U384.modsub(alphaSq, eightBeta, p);
            }

            // newY = alpha * (4*beta - X3) - 8*gamma^2
            {
                uint256 diff = U384.modsub(s[3], s[4], p);
                uint256 newY = U384.modmul(call, s[2], diff);
                uint256 gammaSq = U384.modexp(call, s[1], 2);
                uint256 eightGammaSq = U384.modshl1(U384.modshl1(U384.modshl1(gammaSq, p), p), p);
                U384.modsubAssign(newY, eightGammaSq, p);
                P.Y = newY;
            }

            P.X = s[4];
        }
    }

    // ─────────────────────────────────────────────────────────────────────────────────────
    // In-place general Jacobian addition: A += B.
    //   U1 = Ax * Bz^2;  U2 = Bx * Az^2
    //   S1 = Ay * Bz^3;  S2 = By * Az^3
    //   H = U2 - U1;  r = 2*(S2 - S1)
    //   I = (2H)^2;  J = H*I;  V = U1*I
    //   X3 = r^2 - J - 2V
    //   Y3 = r*(V - X3) - 2*S1*J
    //   Z3 = ((Az + Bz)^2 - Az^2 - Bz^2) * H
    // ─────────────────────────────────────────────────────────────────────────────────────

    function _addJ(uint256 call, uint256 p, Pt memory A, Pt memory B) private view {
        unchecked {
            if (U384.eqInteger(A.Z, 0)) {
                A.X = B.X.copy();
                A.Y = B.Y.copy();
                A.Z = B.Z.copy();
                return;
            }
            if (U384.eqInteger(B.Z, 0)) {
                return;
            }

            // Pack the long-lived intermediates we need across stages into a small scratch
            // struct so Solidity's stack stays under the 16-slot legacy limit.
            //   s[0] = Z1Z1   s[1] = Z2Z2   s[2] = U1    s[3] = S1
            //   s[4] = H      s[5] = r      s[6] = I     s[7] = J     s[8] = V
            uint256[9] memory s;
            s[0] = U384.modexp(call, A.Z, 2);
            s[1] = U384.modexp(call, B.Z, 2);

            {
                uint256 U2 = U384.modmul(call, B.X, s[0]);
                s[2] = U384.modmul(call, A.X, s[1]);

                uint256 S2 = U384.modmul(call, B.Y, A.Z);
                S2 = U384.modmul(call, S2, s[0]);
                s[3] = U384.modmul(call, A.Y, B.Z);
                s[3] = U384.modmul(call, s[3], s[1]);

                if (U384.eq(s[2], U2)) {
                    if (U384.eq(s[3], S2)) {
                        _doubleJ(call, p, A);
                        return;
                    }
                    A.X = U384.init(0);
                    A.Y = U384.init(1);
                    A.Z = U384.init(0);
                    return;
                }

                s[4] = U384.modsub(U2, s[2], p);
                s[5] = U384.modsub(S2, s[3], p);
                U384.modaddAssign(s[5], s[5].copy(), p);
            }

            s[6] = U384.modexp(call, U384.modshl1(s[4], p), 2);
            s[7] = U384.modmul(call, s[4], s[6]);
            s[8] = U384.modmul(call, s[2], s[6]);

            // newX = r^2 - J - 2V, written straight back into A.X.
            {
                uint256 rrSq = U384.modexp(call, s[5], 2);
                A.X = U384.modsub(rrSq, s[7], p);
                U384.modsubAssign(A.X, U384.modshl1(s[8], p), p);
            }

            // newY = r*(V - X3) - 2*S1*J, written into A.Y.
            {
                A.Y = U384.modmul(call, s[5], U384.modsub(s[8], A.X, p));
                uint256 twoS1J = U384.modshl1(U384.modmul(call, s[3], s[7]), p);
                U384.modsubAssign(A.Y, twoS1J, p);
            }

            // newZ = ((Az + Bz)^2 - Z1Z1 - Z2Z2) * H, written into A.Z (last reader of A.Z).
            {
                uint256 zSumSq = U384.modexp(call, U384.modadd(A.Z, B.Z, p), 2);
                U384.modsubAssign(zSumSq, s[0], p);
                U384.modsubAssign(zSumSq, s[1], p);
                A.Z = U384.modmul(call, zSumSq, s[4]);
            }
        }
    }
}
