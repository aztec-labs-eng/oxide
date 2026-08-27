// Checks the SIPA v2 resolution-index derivation: RFC 5869 conformance for the day-key HKDF, byte-exact vectors for
// every intermediate, and the permutation properties the counter allocator relies on. Run with
// OXIDE_GENERATE_TEST_DATA=1 to rewrite src/fixtures/sipa_index_vectors.ts.
import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { describe, expect, it } from '@jest/globals';
import { extract, hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { createHash, hkdfSync } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { RFC5869_SHA256_VECTORS } from './fixtures/rfc5869_vectors.js';
import { SIPA_INDEX_VECTORS, type SipaIndexVector } from './fixtures/sipa_index_vectors.js';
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

const FIXTURE = 'fixtures/sipa_index_vectors.ts';

/** Test key material only. Derived from a label so the fixture can be reproduced without shipping a random secret. */
function testMaster(label: string): Buffer {
  return createHash('sha256').update(`SIPA-V2-NONCE-MASTER-TEST/${label}`, 'utf8').digest();
}

const MASTER_A = testMaster('a');
const MASTER_B = testMaster('b');
const REGISTRY = Buffer.from('1111111111111111111111111111111111111111', 'hex');
const REGISTRY_B = Buffer.from('4444444444444444444444444444444444444444', 'hex');
const NODE = Buffer.from('3333333333333333333333333333333333333333333333333333333333333333', 'hex');
const NODE_B = Buffer.from('5555555555555555555555555555555555555555555555555555555555555555', 'hex');

/** The inputs the committed vectors cover. Appendix A's DLEQ vector supplies the registry, node and day. */
const VECTOR_INPUTS: { label: string; input: ResolutionIndexInput }[] = [
  {
    label: 'appendix-a-first-counter',
    input: { master: MASTER_A, chainId: 1n, registry: REGISTRY, node: NODE, day: 20000, counter: 0 },
  },
  {
    label: 'appendix-a-mid-counter',
    input: { master: MASTER_A, chainId: 1n, registry: REGISTRY, node: NODE, day: 20000, counter: 424242 },
  },
  {
    label: 'appendix-a-last-counter',
    input: { master: MASTER_A, chainId: 1n, registry: REGISTRY, node: NODE, day: 20000, counter: MAX_NONCE - 1 },
  },
  {
    label: 'next-day',
    input: { master: MASTER_A, chainId: 1n, registry: REGISTRY, node: NODE, day: 20001, counter: 0 },
  },
  { label: 'day-zero', input: { master: MASTER_A, chainId: 1n, registry: REGISTRY, node: NODE, day: 0, counter: 0 } },
  {
    label: 'day-max',
    input: { master: MASTER_A, chainId: 1n, registry: REGISTRY, node: NODE, day: 0xffffffff, counter: 0 },
  },
  {
    label: 'other-node',
    input: { master: MASTER_A, chainId: 1n, registry: REGISTRY, node: NODE_B, day: 20000, counter: 0 },
  },
  {
    label: 'other-registry',
    input: { master: MASTER_A, chainId: 1n, registry: REGISTRY_B, node: NODE, day: 20000, counter: 0 },
  },
  {
    label: 'other-chain',
    input: { master: MASTER_A, chainId: 11155111n, registry: REGISTRY, node: NODE, day: 20000, counter: 0 },
  },
  {
    label: 'other-master',
    input: { master: MASTER_B, chainId: 1n, registry: REGISTRY, node: NODE, day: 20000, counter: 0 },
  },
];

const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');

/** Recomputes a whole vector from its inputs, so generation and checking share one code path. */
function derive(label: string, input: ResolutionIndexInput): SipaIndexVector {
  const salt = deploymentSalt(input.chainId, input.registry);
  const dayKey = deriveDayKey(input.master, salt, input.day);
  const tweak = nonceTweak(input.node);
  return {
    label,
    master: hex(input.master),
    chainId: input.chainId,
    registry: hex(input.registry),
    node: hex(input.node),
    day: input.day,
    counter: input.counter,
    deploymentSalt: hex(salt),
    dayKey: hex(dayKey),
    dayKeyId: hex(dayKeyId(dayKey)),
    tweak: hex(tweak),
    nonce: encodeNonce(dayKey, tweak, input.counter),
  };
}

/** The package's fixture directory, located by an existing fixture so the path does not depend on the working dir. */
function fixturePath(): string {
  let dir = process.cwd();
  while (!existsSync(join(dir, 'src', FIXTURE))) {
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not locate ${FIXTURE} walking up from ${process.cwd()}`);
    }
    dir = parent;
  }
  return join(dir, 'src', FIXTURE);
}

function writeFixture(vectors: SipaIndexVector[]): void {
  const rows = vectors
    .map(vector =>
      [
        '  {',
        `    label: '${vector.label}',`,
        `    master: '${vector.master}',`,
        `    chainId: ${vector.chainId}n,`,
        `    registry: '${vector.registry}',`,
        `    node: '${vector.node}',`,
        `    day: ${vector.day},`,
        `    counter: ${vector.counter},`,
        `    deploymentSalt: '${vector.deploymentSalt}',`,
        `    dayKey: '${vector.dayKey}',`,
        `    dayKeyId: '${vector.dayKeyId}',`,
        `    tweak: '${vector.tweak}',`,
        `    nonce: ${vector.nonce},`,
        '  },',
      ].join('\n'),
    )
    .join('\n');
  const source = `// Conformance vectors for the SIPA v2 resolution-index derivation, produced by resolution_index.test.ts and
// regenerated with OXIDE_GENERATE_TEST_DATA=1. Unlike the NIST, ACVP and RFC 5869 fixtures beside it, this set is not
// an independent source: it is the regression guard for this implementation and the anchor a later Rust or C++
// resolver is checked against. The FF1 core it rests on is the one the published vectors validate.
//
// Every key here is test material. \`master\` is \`SHA-256("SIPA-V2-NONCE-MASTER-TEST/<a|b>")\`, never a deployed secret.
export type SipaIndexVector = {
  label: string;
  master: string;
  chainId: bigint;
  registry: string;
  node: string;
  day: number;
  counter: number;
  deploymentSalt: string;
  dayKey: string;
  dayKeyId: string;
  tweak: string;
  nonce: number;
};

export const SIPA_INDEX_VECTORS: SipaIndexVector[] = [
${rows}
];
`;
  writeFileSync(fixturePath(), source);
}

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

describe('resolution index vectors', () => {
  if (process.env.OXIDE_GENERATE_TEST_DATA) {
    it('regenerates the fixture', () => {
      writeFixture(VECTOR_INPUTS.map(({ label, input }) => derive(label, input)));
    });
    return;
  }

  it('covers every input the fixture claims', () => {
    expect(SIPA_INDEX_VECTORS.map(vector => vector.label)).toEqual(VECTOR_INPUTS.map(({ label }) => label));
  });

  it.each(SIPA_INDEX_VECTORS)('reproduces every intermediate of $label', vector => {
    const { input } = VECTOR_INPUTS.find(candidate => candidate.label === vector.label)!;
    expect(derive(vector.label, input)).toEqual(vector);
  });

  it.each(SIPA_INDEX_VECTORS)('reaches the same nonce and day key id through resolutionNonce for $label', vector => {
    const { input } = VECTOR_INPUTS.find(candidate => candidate.label === vector.label)!;
    const { nonce, dayKeyId: id } = resolutionNonce(input);
    expect({ nonce, dayKeyId: hex(id) }).toEqual({ nonce: vector.nonce, dayKeyId: vector.dayKeyId });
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
