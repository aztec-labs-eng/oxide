// Checks the FF1 port against the nine published NIST samples and pins the parameter derivation that SP 800-38G
// Revision 1 forbids computing in floating point.
import { describe, expect, it } from '@jest/globals';

import { ff1Encrypt } from './ff1.js';
import { NIST_FF1_VECTORS, type NistFf1Vector } from './fixtures/nist_ff1_vectors.js';

/** The samples encode their numeral strings as text over an alphabet whose index is the numeral value. */
function encrypt(vector: NistFf1Vector): string {
  const numerals = [...vector.pt].map(character => vector.alphabet.indexOf(character));
  const out = ff1Encrypt(Buffer.from(vector.key, 'hex'), Buffer.from(vector.tweak, 'hex'), vector.radix, numerals);
  return out.map(numeral => vector.alphabet[numeral]).join('');
}

const SIX_ZEROS = [0, 0, 0, 0, 0, 0];

describe('ff1Encrypt', () => {
  it.each(NIST_FF1_VECTORS)('matches NIST sample $sample', vector => {
    expect(encrypt(vector)).toBe(vector.ct);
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
