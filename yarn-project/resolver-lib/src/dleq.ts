// Chaum-Pedersen DLEQ proof over BN254 G1, made non-interactive with Fiat-Shamir over a 432-byte context
// (engineering-design-docs/sipa_v2.md, section 6.9). The proof shows `log_g1(A1) = log_P(V)`, which ties the
// resolver's published `V = [a]P` to its registered key `A1`. TS reference and prover for
// l1-contracts/src/periphery/lib/dleq/Dleq.sol; dleq.test.ts generates the fixture vectors the Solidity
// tests read.
import { DLEQ_NONCE_LABEL, DST_DLEQ } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { bn254 } from '@noble/curves/bn254.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { type G1Affine, type G2Affine, P, R } from './bn254.js';
import { address20, node32, u32, u256 } from './encodings.js';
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

function requireFp(value: bigint) {
  if (value < 0n || value >= P) {
    throw new Error('coordinate is not a canonical base field element');
  }
}

function validG1(point: G1Affine) {
  requireFp(point.x);
  requireFp(point.y);
  const projective = bn254.G1.Point.fromAffine(point);
  if (projective.is0()) {
    throw new Error('G1 point is infinity');
  }
  projective.assertValidity();
  return projective;
}

/** `g1(X, Y)`: 64 bytes. Rejects a non-canonical coordinate, an off-curve point and infinity. */
export function g1Bytes(point: G1Affine): Buffer {
  validG1(point);
  return Buffer.concat([u256(point.x), u256(point.y)]);
}

/** `g2(X, Y)`: 128 bytes, each Fp2 imaginary limb first. Rejects invalid, off-subgroup and infinity points. */
export function g2Bytes(point: G2Affine): Buffer {
  for (const limb of [point.x.c0, point.x.c1, point.y.c0, point.y.c1]) {
    requireFp(limb);
  }
  const projective = bn254.G2.Point.fromAffine(point);
  if (projective.is0()) {
    throw new Error('G2 point is infinity');
  }
  projective.assertValidity();
  return Buffer.concat([u256(point.x.c1), u256(point.x.c0), u256(point.y.c1), u256(point.y.c0)]);
}

/** Serializes the exact 432-byte context both the prover and the verifier hash. */
export function serializeProofContext(ctx: ProofContext): Buffer {
  const out = Buffer.concat([
    u256(ctx.chainId),
    address20(ctx.registry, 'registry'),
    node32(ctx.node),
    g1Bytes(ctx.a1),
    g2Bytes(ctx.b2),
    g1Bytes(ctx.p),
    g1Bytes(ctx.v),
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
  return hashToScalar(Buffer.concat([Buffer.from(ctx), g1Bytes(t1), g1Bytes(t2)]), R, DST_DLEQ_STRING);
}

/**
 * Proves `log_g1([a]g1) = log_P([a]P)` for the caller's 432-byte context. The nonce `t` comes from RFC 6979,
 * so the proof is deterministic, and the prover self-verifies before returning. `c = 0` and `z = 0` are
 * valid outputs and never cause a retry.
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
  const z = (t + c * a) % R;
  const proof = { c, z };
  const a1 = bn254.G1.Point.BASE.multiply(a).toAffine();
  const v = pPoint.multiply(a).toAffine();
  if (!verifyDleq(a1, p, v, proof, ctx)) {
    throw new Error('self-verification failed');
  }
  return proof;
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
