// Chaum-Pedersen DLEQ proof over BN254 G1, made non-interactive with Fiat-Shamir over a 432-byte context
// The proof shows `log_g1(A1) = log_P(V)`, which ties the resolver's published `V = [a]P` to its registered key `A1`.
// TS reference and prover for l1-contracts/src/periphery/lib/dleq/Dleq.sol.
import { DLEQ_NONCE_LABEL, DST_DLEQ } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { bn254 } from '@noble/curves/bn254.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { type G1Affine, type G2Affine, R } from './bn254.js';
import { address20, g1, g2, node32, u32, u256 } from './encodings.js';
import { hashToScalar } from './hash_to_scalar.js';
import { rfc6979Nonce } from './rfc6979.js';

export const DST_DLEQ_STRING = DST_DLEQ.toString('ascii');

export const PROOF_CONTEXT_BYTES = 432;

export type DleqProof = { c: bigint; z: bigint };

/** The values the 432-byte proof context binds. `expectedSipa` is the 20 address bytes in display order. */
export type ProofContext = {
  chainId: bigint;
  registry: Uint8Array;
  node: Uint8Array;
  a1: G1Affine;
  b2: G2Affine;
  p: G1Affine;
  v: G1Affine;
  day: number;
  nonce: number;
  expectedSipa: Uint8Array;
};

/** Loads a point for the scalar multiplications. Rejects a non-canonical coordinate, an off-curve point and infinity. */
function validG1(point: G1Affine) {
  const projective = bn254.G1.Point.fromAffine(point);
  if (projective.is0()) {
    throw new Error('G1 point is infinity');
  }
  projective.assertValidity();
  return projective;
}

/** Serializes the exact 432-byte context both the prover and the verifier hash. */
export function serializeProofContext(ctx: ProofContext): Buffer {
  const out = Buffer.concat([
    u256(ctx.chainId),
    address20(ctx.registry, 'registry'),
    node32(ctx.node),
    g1(ctx.a1, 'a1'),
    g2(ctx.b2, 'b2'),
    g1(ctx.p, 'p'),
    g1(ctx.v, 'v'),
    u32(ctx.day, 'day'),
    u32(ctx.nonce, 'nonce'),
    address20(ctx.expectedSipa, 'expectedSIPA'),
  ]);
  if (out.length !== PROOF_CONTEXT_BYTES) {
    throw new Error(`proof context is ${out.length} bytes, expected ${PROOF_CONTEXT_BYTES}`);
  }
  return out;
}

/** The Fiat-Shamir challenge over the 560-byte message `ctx || g1(T1) || g1(T2)`. */
function challenge(ctx: Uint8Array, t1: G1Affine, t2: G1Affine): bigint {
  return hashToScalar(Buffer.concat([Buffer.from(ctx), g1(t1, 'T1'), g1(t2, 'T2')]), R, DST_DLEQ_STRING);
}

/**
 * Proves `log_g1([a]g1) = log_P([a]P)` for the caller's 432-byte context. The nonce `t` comes from RFC 6979.
 * The caller MUST `verifyDleq` against its own `a1` and `v` before it responds (section 6.9).
 */
export function proveDleq(a: bigint, p: G1Affine, ctx: Uint8Array): DleqProof {
  if (a <= 0n || a >= R) {
    throw new Error('secret out of range');
  }
  if (ctx.length !== PROOF_CONTEXT_BYTES) {
    throw new Error(`proof context is ${ctx.length} bytes, expected ${PROOF_CONTEXT_BYTES}`);
  }
  const pPoint = validG1(p);
  const h1 = sha256(Buffer.concat([DLEQ_NONCE_LABEL, Buffer.from(ctx)]));
  const t = rfc6979Nonce(R, a, h1);
  const c = challenge(ctx, bn254.G1.Point.BASE.multiply(t).toAffine(), pPoint.multiply(t).toAffine());
  return { c, z: (t + c * a) % R };
}

/** Verifies a proof. Returns false instead of throwing, so a malformed input is a rejection, not a crash. */
export function verifyDleq(a1: G1Affine, p: G1Affine, v: G1Affine, proof: DleqProof, ctx: Uint8Array): boolean {
  if (ctx.length !== PROOF_CONTEXT_BYTES) {
    return false;
  }
  if (proof.c < 0n || proof.c >= R || proof.z < 0n || proof.z >= R) {
    return false;
  }
  let points;
  try {
    points = [validG1(a1), validG1(p), validG1(v)];
  } catch {
    return false;
  }
  const [a1Point, pPoint, vPoint] = points;
  // multiplyUnsafe accepts the valid scalars 0, c and z; verification needs no constant-time arithmetic.
  const t1 = bn254.G1.Point.BASE.multiplyUnsafe(proof.z).subtract(a1Point.multiplyUnsafe(proof.c));
  const t2 = pPoint.multiplyUnsafe(proof.z).subtract(vPoint.multiplyUnsafe(proof.c));
  if (t1.is0() || t2.is0()) {
    return false;
  }
  return challenge(ctx, t1.toAffine(), t2.toAffine()) === proof.c;
}
