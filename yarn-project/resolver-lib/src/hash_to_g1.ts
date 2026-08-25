// TS reference for l1-contracts/src/periphery/lib/bn254/HashToG1.sol. Both sides must be byte for byte
// compatible with `bn254.HashToG1` from gnark-crypto v0.21.0, which SIPA v2 pins as normative.
// hash_to_g1.test.ts generates the fixture vectors the Solidity tests read.
import { DST_INDEX } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { hash_to_field as nobleHashToField } from '@noble/curves/abstract/hash-to-curve.js';
import { bn254 } from '@noble/curves/bn254.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { type G1Affine, P } from './bn254.js';

const Fp = bn254.fields.Fp;

/** The `b` coefficient of `E/Fp: y^2 = x^3 + 3`. */
const B = 3n;
/** `Z`, the Shallue-van de Woestijne parameter gnark uses for BN254 G1. */
const Z = 1n;
/** `c1 = g(Z)`. */
const C1 = 4n;
/** `c2 = -Z / 2`. */
const C2 = 0x183227397098d014dc2822db40c0ac2ecbc0b548b438e5469e10460b6c3e7ea3n;
/** `c3 = sqrt(-g(Z) * (3 * Z^2 + 4 * A))`, the root whose `sgn0` is zero. */
const C3 = 0x16789af3a83522eb353c98fc6b36d713d5d8d1cc5dffffffan;
/** `c4 = -4 * g(Z) / (3 * Z^2 + 4 * A)`. */
const C4 = 0x10216f7ba065e00de81ac1e7808072c9dd2b2385cd7b438469602eb24829a9bdn;

/** RFC 9380 hash-to-field parameters for the BN254 G1 random-oracle suite. */
const H2F_OPTS = { p: P, m: 1, k: 128, expand: 'xmd', hash: sha256 } as const;

/** The pinned SIPA v2 resolution-index tag, read from the shared constants so all three languages agree. */
export const DST_INDEX_STRING = DST_INDEX.toString('ascii');

/** `g(x) = x^3 + 3`, the right-hand side of the curve equation. */
function g(x: bigint): bigint {
  return Fp.add(Fp.mul(Fp.sqr(x), x), B);
}

/**
 * Expands `message` into the two field elements the random-oracle suite maps. noble's `hash_to_field` computes
 * `L = 48` for BN254 and runs the same `expand_message_xmd` gnark does, so only the map below is hand-written.
 */
export function hashToField(message: Uint8Array, dst: string): [bigint, bigint] {
  const u = nobleHashToField(message, 2, { ...H2F_OPTS, DST: dst });
  return [u[0][0], u[1][0]];
}

/**
 * Maps a field element to a point of the curve with the straight-line Shallue-van de Woestijne construction of
 * RFC 9380 Appendix F.1. Every input is public, so this branches instead of using constant-time selects.
 */
export function mapToCurve(u: bigint): G1Affine {
  if (u < 0n || u >= P) {
    throw new Error(`field element out of range: ${u}`);
  }
  let tv1 = Fp.mul(Fp.sqr(u), C1);
  const tv2 = Fp.add(1n, tv1);
  tv1 = Fp.sub(1n, tv1);
  const tv3 = inv0(Fp.mul(tv1, tv2));
  const tv4 = Fp.mul(Fp.mul(Fp.mul(u, tv1), tv3), C3);

  const candidates = [Fp.sub(C2, tv4), Fp.add(C2, tv4)];
  const t = Fp.mul(Fp.sqr(tv2), tv3);
  candidates.push(Fp.add(Z, Fp.mul(Fp.sqr(t), C4)));

  for (const x of candidates) {
    const gx = g(x);
    if (!isSquare(gx)) {
      continue;
    }
    let y = Fp.sqrt(gx);
    // RFC 9380 `sgn0` for `m = 1` is the low bit, and the map must reproduce the sign of `u`.
    if ((u & 1n) !== (y & 1n)) {
      y = Fp.neg(y);
    }
    return { x, y };
  }
  throw new Error(`map to curve failed for u = ${u}`);
}

/** Hashes `message` to a point of G1. The two mapped points cancel only on an expander collision. */
export function hashToG1(message: Uint8Array, dst: string = DST_INDEX_STRING): G1Affine {
  const [u0, u1] = hashToField(message, dst);
  const q0 = bn254.G1.Point.fromAffine(mapToCurve(u0));
  const q1 = bn254.G1.Point.fromAffine(mapToCurve(u1));
  const p = q0.add(q1);
  if (p.is0()) {
    throw new Error('hashed to the point at infinity');
  }
  return p.toAffine();
}

/** The inputs the 284-byte hash-to-curve message binds. */
export type IndexMessage = {
  chainId: bigint;
  /** The registry address, as 20 bytes in display order. */
  registry: Uint8Array;
  /** The raw 32 bytes of the ENS namehash node. */
  node: Uint8Array;
  a1: G1Affine;
  b2: { x: { c0: bigint; c1: bigint }; y: { c0: bigint; c1: bigint } };
  day: number;
  nonce: number;
};

/** The exact byte length of the hash-to-curve message. */
export const INDEX_MESSAGE_BYTES = 284;

/**
 * Builds the 284-byte message. G2 coefficients are emitted imaginary limb first, the order EIP-197 uses, and
 * nothing is ABI padded. `AccountRegistry` must rebuild this from storage in the same order.
 */
export function serializeIndexMessage(m: IndexMessage): Buffer {
  const out = Buffer.concat([
    u256(m.chainId),
    fixed(m.registry, 20, 'registry'),
    fixed(m.node, 32, 'node'),
    u256(m.a1.x),
    u256(m.a1.y),
    u256(m.b2.x.c1),
    u256(m.b2.x.c0),
    u256(m.b2.y.c1),
    u256(m.b2.y.c0),
    u32(m.day, 'day'),
    u32(m.nonce, 'nonce'),
  ]);
  if (out.length !== INDEX_MESSAGE_BYTES) {
    throw new Error(`index message is ${out.length} bytes, expected ${INDEX_MESSAGE_BYTES}`);
  }
  return out;
}

/** RFC 9380 `inv0`, which sends zero to zero. It is reached only at the exceptional inputs `u = +-1/2`. */
function inv0(a: bigint): bigint {
  return a === 0n ? 0n : Fp.inv(a);
}

function isSquare(a: bigint): boolean {
  return a === 0n || Fp.pow(a, (P - 1n) / 2n) === 1n;
}

function u256(x: bigint): Buffer {
  if (x < 0n || x >= 1n << 256n) {
    throw new Error(`value out of range for u256: ${x}`);
  }
  return Buffer.from(x.toString(16).padStart(64, '0'), 'hex');
}

function u32(x: number, what: string): Buffer {
  if (!Number.isInteger(x) || x < 0 || x > 0xffffffff) {
    throw new Error(`${what} out of range for u32: ${x}`);
  }
  return Buffer.from(x.toString(16).padStart(8, '0'), 'hex');
}

function fixed(value: Uint8Array, length: number, what: string): Buffer {
  if (value.length !== length) {
    throw new Error(`${what} is ${value.length} bytes, expected ${length}`);
  }
  return Buffer.from(value);
}
