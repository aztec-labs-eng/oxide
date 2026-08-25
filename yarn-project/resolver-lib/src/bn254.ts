// TS reference for the BN254 pairing in l1-contracts/src/periphery/lib/bn254/Pairing.sol. The arithmetic comes from
// @noble/curves; this file fixes only the limb order and the serialization that both sides must agree on.
// bn254.test.ts generates the fixture vectors the Solidity tests read.
import { bn254 } from '@noble/curves/bn254.js';

/** An Fp2 element `c0 + c1*u`, in @noble/curves' representation. */
export type Fp2 = { c0: bigint; c1: bigint };
/** An Fp6 element `c0 + c1*v + c2*v^2`. */
export type Fp6 = { c0: Fp2; c1: Fp2; c2: Fp2 };
/** An Fp12 element `c0 + c1*w`, the type a pairing returns. */
export type Fp12 = { c0: Fp6; c1: Fp6 };

/** A G1 point in affine coordinates. */
export type G1Affine = { x: bigint; y: bigint };
/** A G2 point in affine coordinates, each coordinate an Fp2 element. */
export type G2Affine = { x: Fp2; y: Fp2 };

/** Twelve 32-byte big-endian limbs. */
export const FP12_SER_BYTES = 384;

/** The BN254 base field modulus. */
export const P = bn254.fields.Fp.ORDER;
/** The BN254 scalar field modulus, and the order of G1 and G2. */
export const R = bn254.fields.Fr.ORDER;

/**
 * Flattens `c0 + c1*w` to twelve limbs: the six of `c0` then the six of `c1`, each Fp6 as
 * [c0.c0, c0.c1, c1.c0, c1.c1, c2.c0, c2.c1]. The Solidity `uint256[12]` buffers use the same order.
 */
export function fp12ToLimbs(s: Fp12): bigint[] {
  return [
    s.c0.c0.c0,
    s.c0.c0.c1,
    s.c0.c1.c0,
    s.c0.c1.c1,
    s.c0.c2.c0,
    s.c0.c2.c1,
    s.c1.c0.c0,
    s.c1.c0.c1,
    s.c1.c1.c0,
    s.c1.c1.c1,
    s.c1.c2.c0,
    s.c1.c2.c1,
  ];
}

/** Rebuilds an Fp12 element from the twelve limbs `fp12ToLimbs` produces. */
export function fp12FromLimbs(limbs: bigint[]): Fp12 {
  if (limbs.length !== 12) {
    throw new Error(`expected 12 limbs, got ${limbs.length}`);
  }
  const fp2 = (i: number): Fp2 => ({ c0: limbs[i], c1: limbs[i + 1] });
  const fp6 = (i: number): Fp6 => ({ c0: fp2(i), c1: fp2(i + 2), c2: fp2(i + 4) });
  return { c0: fp6(0), c1: fp6(6) };
}

/**
 * Reorders the twelve limbs into the six Fp2 coefficients c00, c01, c02, c10, c11 and c12, each as the imaginary limb
 * then the real limb, which is the Fp2 order EIP-197 uses.
 */
export function serGtLimbs(s: Fp12): bigint[] {
  const limbs = fp12ToLimbs(s);
  const out: bigint[] = [];
  for (let i = 0; i < 12; i += 2) {
    out.push(limbs[i + 1], limbs[i]);
  }
  return out;
}

/**
 * Serializes an Fp12 element to the 384 bytes that the two scalar derivations hash. `Pairing.serialize` must produce
 * the same bytes: a mismatch is accepted on chain and leaves the recipient unable to rederive the scalars.
 */
export function serializeFp12(s: Fp12): Buffer {
  const out = Buffer.alloc(FP12_SER_BYTES);
  serGtLimbs(s).forEach((limb, i) => {
    if (limb < 0n || limb >= P) {
      throw new Error(`limb ${i} out of range`);
    }
    Buffer.from(limb.toString(16).padStart(64, '0'), 'hex').copy(out, i * 32);
  });
  return out;
}

/** Computes the pairing of `p` and `q`, including the final exponentiation. */
export function pairing(p: G1Affine, q: G2Affine): Fp12 {
  return bn254.pairing(g1FromAffine(p), g2FromAffine(q), true);
}

/** Computes the Miller loop, without the final exponentiation, so the two halves can be tested apart. */
export function millerLoop(p: G1Affine, q: G2Affine): Fp12 {
  return bn254.pairing(g1FromAffine(p), g2FromAffine(q), false);
}

/** Multiplies the G1 generator by `k`. */
export function g1Mul(k: bigint): G1Affine {
  return bn254.G1.Point.BASE.multiply(k).toAffine();
}

/** Multiplies the G2 generator by `k`. */
export function g2Mul(k: bigint): G2Affine {
  return bn254.G2.Point.BASE.multiply(k).toAffine();
}

function g1FromAffine(p: G1Affine) {
  return bn254.G1.Point.fromAffine(p);
}

function g2FromAffine(q: G2Affine) {
  return bn254.G2.Point.fromAffine(q);
}
