// The canonical encodings of the SIPA v2 appendix. TODO(sn) reference the spec.
// Concatenation is raw: no ABI padding, offsets, length prefixes, compression flags or separators.
// Every serializer validates its input, because the appendix requires implementations to validate before hashing.
import { bn254 } from '@noble/curves/bn254.js';

import { type Fp2, type G1Affine, type G2Affine, P, R } from './bn254.js';

/** `u32(x)`: exactly 4 bytes, unsigned big-endian. */
export function u32(value: number, what: string): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${what} out of range for u32: ${value}`);
  }
  return Buffer.from(value.toString(16).padStart(8, '0'), 'hex');
}

/** `u256(x)`: exactly 32 bytes, unsigned big-endian. */
export function u256(value: bigint, what = 'value'): Buffer {
  if (value < 0n || value >= 1n << 256n) {
    throw new Error(`${what} out of range for u256: ${value}`);
  }
  return Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
}

/** `scalar(x)`: `u256(x)` in the canonical range `0 <= x < r`. Reject a larger value; do not reduce it modulo `r`. */
export function scalar(value: bigint, what = 'scalar'): Buffer {
  if (value < 0n || value >= R) {
    throw new Error(`${what} is not a canonical BN254 scalar: ${value}`);
  }
  return u256(value, what);
}

/** `fp(x)`: `u256(x)` in the canonical range `0 <= x < p`. Reject a larger value; do not reduce it modulo `p`. */
export function fp(value: bigint, what = 'Fp element'): Buffer {
  if (value < 0n || value >= P) {
    throw new Error(`${what} is not a canonical BN254 Fp element: ${value}`);
  }
  return u256(value, what);
}

/** `fp2(a*i + b) = fp(a) || fp(b)`: the imaginary coefficient first, as EIP-197 specifies. */
export function fp2(value: Fp2, what = 'Fp2 element'): Buffer {
  return Buffer.concat([fp(value.c1, `${what}_im`), fp(value.c0, `${what}_re`)]);
}

/** `g1(X, Y) = fp(X) || fp(Y)`: exactly 64 bytes. Infinity is forbidden and the point must satisfy `Y^2 = X^3 + 3`. */
export function g1(point: G1Affine, what = 'G1 point'): Buffer {
  const bytes = Buffer.concat([fp(point.x, `${what}.x`), fp(point.y, `${what}.y`)]);
  requireValidPoint(what, () => bn254.G1.Point.fromAffine(point));
  return bytes;
}

/** `g2(X, Y) = fp2(X) || fp2(Y)`: exactly 128 bytes, ordered `x_im, x_re, y_im, y_re`. Infinity is forbidden. */
export function g2(point: G2Affine, what = 'G2 point'): Buffer {
  const bytes = Buffer.concat([fp2(point.x, `${what}.x`), fp2(point.y, `${what}.y`)]);
  requireValidPoint(what, () => bn254.G2.Point.fromAffine(point));
  return bytes;
}

/** `address20(x)`: exactly the 20 address bytes in display order, with no left padding to 32 bytes. */
export function address20(value: Uint8Array, what = 'address'): Buffer {
  return fixed(value, 20, what);
}

/** `node32(x)`: exactly the 32 raw bytes of the ENS namehash node, in display order. */
export function node32(value: Uint8Array, what = 'node'): Buffer {
  return fixed(value, 32, what);
}

/** `ASCII(x)`: the displayed US-ASCII bytes of a label, with no terminator and no length prefix. */
export function ascii(label: string): Buffer {
  if (!/^[\x20-\x7e]*$/.test(label)) {
    throw new Error(`label is not printable US-ASCII: ${JSON.stringify(label)}`);
  }
  return Buffer.from(label, 'ascii');
}

/** Validates size and returns Buffer */
export function fixed(array: Uint8Array, expectedLength: number, what: string): Buffer {
  if (array.length !== expectedLength) {
    throw new Error(`${what} is ${array.length} bytes, expected ${expectedLength}`);
  }
  return Buffer.from(array);
}

/** Rejects infinity, an off-curve point and, in G2, a point outside the prime-order subgroup. */
function requireValidPoint(what: string, load: () => { assertValidity: () => void; is0: () => boolean }): void {
  try {
    const point = load();
    // BN254 is a pairing curve, so @noble/curves accepts infinity here. The appendix forbids every encoding of it.
    if (point.is0()) {
      throw new Error('the point at infinity');
    }
    point.assertValidity();
  } catch (error) {
    throw new Error(`${what} is not a valid curve point: ${(error as Error).message}`);
  }
}
