// TypeScript reference for the BN254 pairing that `l1-contracts/src/periphery/lib/bn254/Pairing.sol` mirrors. This file
// generates the fixture vectors the Solidity tests read, so a disagreement between the two is caught only here.
// Treat it as production code, not test scaffolding.
//
// CONVENTIONS PINNED HERE (lifted into engineering-design-docs/sipa.md when the series ends).
//
// Tower, identical to @noble/curves and to gnark:
//   Fp2  = Fp[u]   / (u^2 + 1)
//   Fp6  = Fp2[v]  / (v^3 - (9 + u))
//   Fp12 = Fp6[w]  / (w^2 - v)
// The twist is D-type: E'/Fp2 : y^2 = x^3 + 3/(9 + u). The ate loop size is 6x + 2 with x = 4965661367192848881.
//
// Limb order. An Fp2 element `c0 + c1*u` is the limb pair [c0, c1]. An Fp6 element `c0 + c1*v + c2*v^2` is the six
// limbs [c0.c0, c0.c1, c1.c0, c1.c1, c2.c0, c2.c1]. An Fp12 element `c0 + c1*w` is the six limbs of c0 followed by
// the six of c1. `serializeFp12` writes those twelve limbs as 32-byte big-endian words, so `ser(S)` is 384 bytes.
import { bn254 } from '@noble/curves/bn254.js';

/** An Fp2 element `c0 + c1*u`, in @noble/curves' representation. */
export type Fp2 = { c0: bigint; c1: bigint };
/** An Fp6 element `c0 + c1*v + c2*v^2`. */
export type Fp6 = { c0: Fp2; c1: Fp2; c2: Fp2 };
/** An Fp12 element `c0 + c1*w`. This is the type of a pairing output. */
export type Fp12 = { c0: Fp6; c1: Fp6 };

/** A G1 point in affine coordinates. */
export type G1Affine = { x: bigint; y: bigint };
/** A G2 point in affine coordinates, each coordinate an Fp2 element. */
export type G2Affine = { x: Fp2; y: Fp2 };

/** Byte length of `ser(S)`: twelve 32-byte big-endian limbs. */
export const FP12_SER_BYTES = 384;

/** The BN254 base field modulus. */
export const P = bn254.fields.Fp.ORDER;
/** The BN254 scalar field modulus, and the order of both G1 and G2. */
export const R = bn254.fields.Fr.ORDER;

/** Flattens an Fp12 element to its twelve limbs, in the order `serializeFp12` writes them. */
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
 * Serializes an Fp12 element to the 384 bytes that `salt = sha256_to_field(ser(S))` hashes. Solidity produces the
 * same bytes in `Pairing.serialize`; the two must agree limb for limb, because a mismatch is accepted on chain and
 * leaves the recipient unable to rederive the salt.
 */
export function serializeFp12(s: Fp12): Buffer {
  const out = Buffer.alloc(FP12_SER_BYTES);
  fp12ToLimbs(s).forEach((limb, i) => {
    if (limb < 0n || limb >= P) {
      throw new Error(`limb ${i} out of range`);
    }
    Buffer.from(limb.toString(16).padStart(64, '0'), 'hex').copy(out, i * 32);
  });
  return out;
}

/** Computes the pairing `e(p, q)`, including the final exponentiation. */
export function pairing(p: G1Affine, q: G2Affine): Fp12 {
  return bn254.pairing(g1FromAffine(p), g2FromAffine(q), true);
}

/** Computes the Miller loop of `e(p, q)`, without the final exponentiation. Used to test the two halves apart. */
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
