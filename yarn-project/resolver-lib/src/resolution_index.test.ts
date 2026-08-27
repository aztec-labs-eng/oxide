// Checks the SIPA v2 resolution-index derivation: RFC 5869 conformance for the day-key HKDF, one pinned case that
// fixes every intermediate byte string, and the permutation properties the counter allocator relies on.
import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { describe, expect, it } from '@jest/globals';
import { extract, hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { createHash, hkdfSync } from 'node:crypto';

import { RFC5869_SHA256_VECTORS } from './fixtures/rfc5869_vectors.js';
import {
  DAY_KEY_BYTES,
  NONCE_DIGITS,
  NONCE_RADIX,
  type ResolutionIndexInput,
  dayKeyId,
  deploymentSalt,
  deriveDayKey,
  encodeNonce,
  nonceTweak,
  resolutionNonce,
} from './resolution_index.js';

/** Test key material only. Derived from a label so the pinned case below can be reproduced from this file alone. */
function testMaster(label: string): Buffer {
  return createHash('sha256').update(`SIPA-V2-NONCE-MASTER-TEST/${label}`, 'utf8').digest();
}

const MASTER_A = testMaster('a');
const MASTER_B = testMaster('b');
const REGISTRY = Buffer.from('1111111111111111111111111111111111111111', 'hex');
const REGISTRY_B = Buffer.from('4444444444444444444444444444444444444444', 'hex');
const NODE = Buffer.from('3333333333333333333333333333333333333333333333333333333333333333', 'hex');
const NODE_B = Buffer.from('5555555555555555555555555555555555555555555555555555555555555555', 'hex');

const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');

describe('day key HKDF', () => {
  it.each(RFC5869_SHA256_VECTORS)('matches RFC 5869 case $name', vector => {
    const ikm = Buffer.from(vector.ikm, 'hex');
    const salt = Buffer.from(vector.salt, 'hex');
    const info = Buffer.from(vector.info, 'hex');
    expect(hex(extract(sha256, ikm, salt))).toBe(vector.prk);
    expect(hex(hkdf(sha256, ikm, salt, info, vector.length))).toBe(vector.okm);
    // Two independent HKDF implementations, so a library swap on either side cannot silently move every day key.
    expect(hex(new Uint8Array(hkdfSync('sha256', ikm, salt, info, vector.length)))).toBe(vector.okm);
  });

  it('asks HKDF for an AES-128 key', () => {
    expect(deriveDayKey(MASTER_A, deploymentSalt(1n, REGISTRY), 20000)).toHaveLength(DAY_KEY_BYTES);
  });
});

describe('the derivation chain', () => {
  // The design doc publishes no vector for this layer, so this case is pinned here rather than in a fixture. The
  // values were cross-checked once against an independent implementation of the doc's Appendix A written from the
  // spec text. Every other test in this file compares the code against itself, so this is the only one that fails if
  // a domain separation label, an operand order or a serializer changes. The registry, node and day are the doc's
  // DLEQ conformance vector inputs.
  const salt = deploymentSalt(1n, REGISTRY);
  const dayKey = deriveDayKey(MASTER_A, salt, 20000);

  it('reproduces every intermediate byte string', () => {
    expect(hex(MASTER_A)).toBe('10b27d8ddc8359e5bf2d820ed0135f1a9cb9e75deb76859035cbfdde323fa500');
    expect(hex(salt)).toBe('79bcc907eae735a84e0ed77c2579c2f25e673bdfe51ee83ea1b1e8ce47ace473');
    expect(hex(dayKey)).toBe('83b3669fab3bd9190febce4cda46c7fb');
    expect(hex(dayKeyId(dayKey))).toBe('d02b2c5ab873a0cbdc44be1780ccc050733c56f1fd2a671c79f41cea92ba9c85');
    expect(hex(nonceTweak(NODE))).toBe('69b5b2d3032db226fab0027041143060175fe43c97687d732cde85f676217046');
  });

  it.each([
    [0, 866536],
    [424242, 502114],
    [MAX_NONCE - 1, 989611],
  ])('maps counter %d to nonce %d', (counter, nonce) => {
    expect(encodeNonce(dayKey, nonceTweak(NODE), counter)).toBe(nonce);
    expect(
      resolutionNonce({ master: MASTER_A, chainId: 1n, registry: REGISTRY, node: NODE, day: 20000, counter }),
    ).toEqual({ nonce, dayKeyId: dayKeyId(dayKey) });
  });
});

describe('the nonce permutation', () => {
  const dayKey = deriveDayKey(MASTER_A, deploymentSalt(1n, REGISTRY), 20000);
  const tweak = nonceTweak(NODE);
  /** Enough counters to catch a collision or a range error without paying for the full million on every run. */
  const SAMPLE = 10_000;

  it('stays inside the nonce domain', () => {
    for (let counter = 0; counter < SAMPLE; counter++) {
      const nonce = encodeNonce(dayKey, tweak, counter);
      expect(Number.isInteger(nonce) && nonce >= 0 && nonce < MAX_NONCE).toBe(true);
    }
  });

  it('gives distinct counters distinct nonces', () => {
    const seen = new Set<number>();
    for (let counter = 0; counter < SAMPLE; counter++) {
      seen.add(encodeNonce(dayKey, tweak, counter));
    }
    expect(seen.size).toBe(SAMPLE);
  });

  it('matches the MAX_NONCE domain the registry enforces', () => {
    expect(NONCE_RADIX ** NONCE_DIGITS).toBe(MAX_NONCE);
  });
});

// The whole domain takes about ninety seconds, so it is a deliberate run rather than part of every suite. It is the
// only check that proves the mapping is onto: an allocator that exhausts a day must have issued every nonce once.
const fullDomain = process.env.OXIDE_TEST_FULL_DOMAIN ? describe : describe.skip;
fullDomain('the full nonce domain', () => {
  it(
    'is a bijection of the million counters onto the million nonces',
    () => {
      const dayKey = deriveDayKey(MASTER_A, deploymentSalt(1n, REGISTRY), 20000);
      const tweak = nonceTweak(NODE);
      const seen = new Uint8Array(MAX_NONCE);
      for (let counter = 0; counter < MAX_NONCE; counter++) {
        seen[encodeNonce(dayKey, tweak, counter)] = 1;
      }
      expect(seen.indexOf(0)).toBe(-1);
    },
    10 * 60 * 1000,
  );
});

describe('separation', () => {
  const base: ResolutionIndexInput = {
    master: MASTER_A,
    chainId: 1n,
    registry: REGISTRY,
    node: NODE,
    day: 20000,
    counter: 7,
  };

  it.each([
    ['day', { day: 20001 }],
    ['node', { node: NODE_B }],
    ['registry', { registry: REGISTRY_B }],
    ['chain', { chainId: 11155111n }],
    ['master key', { master: MASTER_B }],
  ])('changes the nonce when the %s changes', (_what, override) => {
    expect(resolutionNonce({ ...base, ...override }).nonce).not.toBe(resolutionNonce(base).nonce);
  });

  it('gives two days uncorrelated sequences, so a nonce exposes no counter position', () => {
    const first = deriveDayKey(MASTER_A, deploymentSalt(1n, REGISTRY), 20000);
    const second = deriveDayKey(MASTER_A, deploymentSalt(1n, REGISTRY), 20001);
    const tweak = nonceTweak(NODE);
    let agreements = 0;
    for (let counter = 0; counter < 256; counter++) {
      if (encodeNonce(first, tweak, counter) === encodeNonce(second, tweak, counter)) {
        agreements++;
      }
    }
    expect(agreements).toBeLessThan(3);
  });

  it('separates the day key id from the day key', () => {
    const dayKey = deriveDayKey(MASTER_A, deploymentSalt(1n, REGISTRY), 20000);
    expect(hex(dayKeyId(dayKey))).not.toContain(hex(dayKey));
  });
});

describe('input validation', () => {
  const base: ResolutionIndexInput = {
    master: MASTER_A,
    chainId: 1n,
    registry: REGISTRY,
    node: NODE,
    day: 20000,
    counter: 0,
  };

  it('rejects a master key, registry or node of the wrong length', () => {
    expect(() => resolutionNonce({ ...base, master: Buffer.alloc(31) })).toThrow('master key is 31 bytes');
    expect(() => resolutionNonce({ ...base, registry: Buffer.alloc(32) })).toThrow('registry is 32 bytes');
    expect(() => resolutionNonce({ ...base, node: Buffer.alloc(20) })).toThrow('node is 20 bytes');
  });

  it('rejects a day outside a u32', () => {
    expect(() => resolutionNonce({ ...base, day: -1 })).toThrow('day out of range for u32');
    expect(() => resolutionNonce({ ...base, day: 0x100000000 })).toThrow('day out of range for u32');
    expect(() => resolutionNonce({ ...base, day: 1.5 })).toThrow('day out of range for u32');
  });

  it('rejects a counter outside the nonce domain', () => {
    expect(() => resolutionNonce({ ...base, counter: -1 })).toThrow('counter out of range');
    expect(() => resolutionNonce({ ...base, counter: MAX_NONCE })).toThrow('counter out of range');
    expect(() => resolutionNonce({ ...base, counter: 1.5 })).toThrow('counter out of range');
    expect(() => resolutionNonce({ ...base, counter: MAX_NONCE - 1 })).not.toThrow();
  });

  it('rejects a chain id outside a u256', () => {
    expect(() => resolutionNonce({ ...base, chainId: -1n })).toThrow('out of range for u256');
    expect(() => resolutionNonce({ ...base, chainId: 1n << 256n })).toThrow('out of range for u256');
  });

  it('never puts key material in an error message', () => {
    const message = (() => {
      try {
        resolutionNonce({ ...base, counter: MAX_NONCE });
        return '';
      } catch (error) {
        return String(error);
      }
    })();
    expect(message).not.toContain(hex(MASTER_A));
    expect(message).not.toContain(hex(deriveDayKey(MASTER_A, deploymentSalt(1n, REGISTRY), 20000)));
  });
});
