// Checks the FF1 port against the nine published NIST samples and against NIST's own ACVP set, and pins the parameter
// derivation that SP 800-38G Revision 1 forbids computing in floating point.
import { describe, expect, it } from '@jest/globals';

import { ff1Encrypt, ff1Parameters } from './ff1.js';
import { ACVP_FF1_VECTORS, type AcvpFf1Vector } from './fixtures/acvp_ff1_vectors.js';
import { NIST_FF1_VECTORS, type NistFf1Vector } from './fixtures/nist_ff1_vectors.js';

/** Every vector set encodes its numeral strings as text over an alphabet whose index is the numeral value. */
function encrypt(vector: AcvpFf1Vector | NistFf1Vector): string {
  const numerals = [...vector.pt].map(character => vector.alphabet.indexOf(character));
  const out = ff1Encrypt(Buffer.from(vector.key, 'hex'), Buffer.from(vector.tweak, 'hex'), vector.radix, numerals);
  return out.map(numeral => vector.alphabet[numeral]).join('');
}

/** The smallest byte count that holds `radix^v - 1`, which is what FF1's `b` must be. */
function minimumBytes(radix: number, v: number): number {
  const largest = BigInt(radix) ** BigInt(v) - 1n;
  let bytes = 1;
  while (1n << BigInt(8 * bytes) <= largest) {
    bytes++;
  }
  return bytes;
}

const SIX_ZEROS = [0, 0, 0, 0, 0, 0];

describe('ff1Encrypt', () => {
  it.each(NIST_FF1_VECTORS)('matches NIST sample $sample', vector => {
    expect(encrypt(vector)).toBe(vector.ct);
  });

  it('matches every ACVP vector', () => {
    for (const vector of ACVP_FF1_VECTORS) {
      expect({ tcId: vector.tcId, ct: encrypt(vector) }).toEqual({ tcId: vector.tcId, ct: vector.ct });
    }
  });

  // The ACVP subsample exists only for the branches the NIST samples miss, so a regression that narrows it must fail
  // loudly: nothing else reaches the `S` expansion, which the SIPA profile itself never uses.
  it('reaches every Q padding length and every S-expansion branch the two sets can produce', () => {
    const reached = [...NIST_FF1_VECTORS, ...ACVP_FF1_VECTORS].map(vector => {
      const { b, blocks } = ff1Parameters(vector.radix, vector.pt.length);
      return { pad: (((-vector.tweak.length / 2 - b - 1) % 16) + 16) % 16, blocks };
    });
    expect([...new Set(reached.map(({ pad }) => pad))].sort((a, b) => a - b)).toEqual([...Array(16).keys()]);
    expect(Math.max(...reached.map(({ blocks }) => blocks))).toBe(6);
  });
});

describe('ff1Parameters', () => {
  // A floating-point `ceil(v * log2(radix))` is what defeated an earlier Bouncy Castle release, and it goes wrong
  // first at the power-of-two radices, where the exact value sits on an integer boundary.
  it('derives the smallest b that holds radix^v - 1, at every radix', () => {
    for (const radix of [2, 4, 8, 16, 32, 64, 256, 1024, 65536, 10, 26, 36, 62]) {
      for (let n = 2; n <= 40; n++) {
        expect({ radix, n, b: ff1Parameters(radix, n).b }).toEqual({ radix, n, b: minimumBytes(radix, n - (n >> 1)) });
      }
    }
  });

  it('gives the SIPA profile a single-block S', () => {
    expect(ff1Parameters(10, 6)).toEqual({ b: 2, d: 8, blocks: 1 });
  });
});

describe('parameter validation', () => {
  const key = Buffer.alloc(16);
  const tweak = Buffer.alloc(0);

  it('rejects an AES key that is not 128, 192 or 256 bits', () => {
    expect(() => ff1Encrypt(Buffer.alloc(15), tweak, 10, SIX_ZEROS)).toThrow('AES key is 15 bytes');
    expect(() => ff1Encrypt(Buffer.alloc(17), tweak, 10, SIX_ZEROS)).toThrow('AES key is 17 bytes');
  });

  it('rejects a radix outside [2, 2^16]', () => {
    expect(() => ff1Encrypt(key, tweak, 1, SIX_ZEROS)).toThrow('radix out of range');
    expect(() => ff1Encrypt(key, tweak, (1 << 16) + 1, SIX_ZEROS)).toThrow('radix out of range');
    expect(() => ff1Encrypt(key, tweak, 10.5, SIX_ZEROS)).toThrow('radix out of range');
  });

  it('rejects a numeral count outside the supported range', () => {
    expect(() => ff1Encrypt(key, tweak, 10, [0])).toThrow('numeral count out of range');
    expect(() => ff1Encrypt(key, tweak, 10, new Array<number>(4097).fill(0))).toThrow('numeral count out of range');
  });

  it('rejects a domain below the one million Revision 1 requires', () => {
    expect(() => ff1Encrypt(key, tweak, 10, [0, 0, 0, 0, 0])).toThrow('domain 10^5 is below the minimum');
    expect(() => ff1Encrypt(key, tweak, 2, new Array<number>(19).fill(0))).toThrow('domain 2^19 is below the minimum');
    expect(() => ff1Encrypt(key, tweak, 2, new Array<number>(20).fill(0))).not.toThrow();
  });

  it('rejects a numeral that the radix cannot represent', () => {
    expect(() => ff1Encrypt(key, tweak, 10, [0, 0, 0, 0, 0, 10])).toThrow('numeral 5 out of range for radix 10');
    expect(() => ff1Encrypt(key, tweak, 10, [0, 0, 0, 0, 0, -1])).toThrow('numeral 5 out of range for radix 10');
    expect(() => ff1Encrypt(key, tweak, 10, [0, 0, 0, 0, 0, 1.5])).toThrow('numeral 5 out of range for radix 10');
  });
});
