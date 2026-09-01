// Pins the canonical encodings of the SIPA v2 appendix: the byte layout, and the ranges and point checks that
// every implementation must apply before it hashes.
import { describe, expect, it } from '@jest/globals';
import { bn254 } from '@noble/curves/bn254.js';

import { type G2Affine, P, R, g1Mul, g2Mul } from './bn254.js';
import { address20, fixed, fp, fp2, g1, g2, node32, scalar, u32, u256 } from './encodings.js';

const A1 = g1Mul(7n);
const B2 = g2Mul(11n);

/** A point of the EIP-197 twist that lies outside the prime-order subgroup, which `g2` must reject. */
function offSubgroupG2(): G2Affine {
  const field = bn254.fields.Fp2;
  const base = bn254.G2.Point.BASE.toAffine();
  const b = field.sub(field.sqr(base.y), field.mul(field.sqr(base.x), base.x));
  const x = field.create({ c0: 2n, c1: 1n });
  const y = field.sqrt(field.add(field.mul(field.sqr(x), x), b));
  const point = { x, y };
  expect(bn254.G2.Point.fromAffine(point).isTorsionFree()).toBe(false);
  return point;
}

describe('integer encodings', () => {
  it('writes u32 as 4 big-endian bytes', () => {
    expect(u32(0, 'day').toString('hex')).toBe('00000000');
    expect(u32(0xffffffff, 'day').toString('hex')).toBe('ffffffff');
  });

  it('rejects a u32 outside [0, 2^32 - 1]', () => {
    expect(() => u32(-1, 'day')).toThrow('day out of range for u32');
    expect(() => u32(0x100000000, 'day')).toThrow('day out of range for u32');
    expect(() => u32(1.5, 'day')).toThrow('day out of range for u32');
  });

  it('writes u256 as 32 big-endian bytes', () => {
    expect(u256(1n).toString('hex')).toBe(`${'0'.repeat(63)}1`);
    expect(u256((1n << 256n) - 1n).toString('hex')).toBe('f'.repeat(64));
  });

  it('rejects a u256 outside [0, 2^256 - 1]', () => {
    expect(() => u256(-1n)).toThrow('out of range for u256');
    expect(() => u256(1n << 256n)).toThrow('out of range for u256');
  });
});

describe('field encodings', () => {
  it('accepts the largest canonical scalar and Fp element', () => {
    expect(scalar(R - 1n).length).toBe(32);
    expect(fp(P - 1n).length).toBe(32);
  });

  it('rejects a non-canonical scalar rather than reducing it modulo r', () => {
    expect(() => scalar(R)).toThrow('scalar is not a canonical BN254 scalar');
    expect(() => scalar(R + 1n)).toThrow('scalar is not a canonical BN254 scalar');
    expect(() => scalar(-1n)).toThrow('scalar is not a canonical BN254 scalar');
  });

  it('rejects a non-canonical Fp element rather than reducing it modulo p', () => {
    expect(() => fp(P)).toThrow('Fp element is not a canonical BN254 Fp element');
    expect(() => fp(P + 1n)).toThrow('Fp element is not a canonical BN254 Fp element');
    expect(() => fp(-1n)).toThrow('Fp element is not a canonical BN254 Fp element');
  });

  it('writes the imaginary coefficient of an Fp2 element first', () => {
    expect(fp2({ c0: 1n, c1: 2n })).toEqual(Buffer.concat([u256(2n), u256(1n)]));
  });

  it('names the coefficient that is out of range', () => {
    expect(() => fp2({ c0: 0n, c1: P }, 'x')).toThrow('x_im is not a canonical');
    expect(() => fp2({ c0: P, c1: 0n }, 'x')).toThrow('x_re is not a canonical');
  });
});

describe('point encodings', () => {
  it('writes g1 as 64 bytes of x then y', () => {
    expect(g1(A1)).toEqual(Buffer.concat([u256(A1.x), u256(A1.y)]));
  });

  it('writes g2 as 128 bytes ordered x_im, x_re, y_im, y_re', () => {
    expect(g2(B2)).toEqual(Buffer.concat([u256(B2.x.c1), u256(B2.x.c0), u256(B2.y.c1), u256(B2.y.c0)]));
  });

  it('rejects infinity in G1 and G2', () => {
    expect(() => g1({ x: 0n, y: 0n })).toThrow('G1 point is not a valid curve point');
    expect(() => g2({ x: { c0: 0n, c1: 0n }, y: { c0: 0n, c1: 0n } })).toThrow('G2 point is not a valid curve point');
  });

  it('rejects a point that is off the curve', () => {
    expect(() => g1({ x: 1n, y: 1n })).toThrow('G1 point is not a valid curve point');
    expect(() => g2({ x: { c0: 1n, c1: 0n }, y: { c0: 1n, c1: 0n } })).toThrow('G2 point is not a valid curve point');
  });

  it('rejects a twist point outside the prime-order subgroup', () => {
    expect(() => g2(offSubgroupG2())).toThrow('G2 point is not a valid curve point');
  });

  it('rejects a non-canonical coordinate before it looks at the curve', () => {
    expect(() => g1({ x: P, y: A1.y })).toThrow('G1 point.x is not a canonical');
    expect(() => g2({ ...B2, y: { c0: 0n, c1: P } }, 'b2')).toThrow('b2.y_im is not a canonical');
  });
});

describe('byte-string encodings', () => {
  it('copies an address and a node unchanged', () => {
    const address = Buffer.alloc(20, 0xab);
    const node = Buffer.alloc(32, 0xcd);
    expect(address20(address)).toEqual(address);
    expect(node32(node)).toEqual(node);
  });

  it('rejects a mis-sized byte string', () => {
    expect(() => address20(Buffer.alloc(32))).toThrow('address is 32 bytes, expected 20');
    expect(() => node32(Buffer.alloc(31))).toThrow('node is 31 bytes, expected 32');
    expect(() => fixed(Buffer.alloc(15), 16, 'day key')).toThrow('day key is 15 bytes, expected 16');
  });
});
