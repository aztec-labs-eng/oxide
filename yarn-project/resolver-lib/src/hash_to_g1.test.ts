// Checks the TS hash-to-curve reference against the published gnark-crypto vectors, and generates the vectors
// the Solidity port is tested against. Run with OXIDE_GENERATE_TEST_DATA=1 to rewrite
// l1-contracts/test/fixtures/hash_to_g1_vectors.json.
import { describe, expect, it } from '@jest/globals';
import { expand_message_xmd as nobleExpandMessageXmd } from '@noble/curves/abstract/hash-to-curve.js';
import { bn254 } from '@noble/curves/bn254.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { P } from './bn254.js';
import { GNARK_NU_DST, GNARK_NU_VECTORS, GNARK_RO_DST, GNARK_RO_VECTORS } from './fixtures/gnark_vectors.js';
import { RFC9380_XMD_DST, RFC9380_XMD_VECTORS } from './fixtures/rfc9380_vectors.js';
import {
  DST_INDEX_STRING,
  INDEX_MESSAGE_BYTES,
  type IndexMessage,
  hashToField,
  hashToG1,
  mapToCurve,
  serializeIndexMessage,
} from './hash_to_g1.js';

const FIXTURE = 'test/fixtures/hash_to_g1_vectors.json';
/** How many random messages carry the TypeScript-to-Solidity differential. */
const DIFFERENTIAL_COUNT = 64;

const hex = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}`;

/** Repo root, located by walking up until the Foundry project is found. Mirrors the bn254 fixture exporter. */
function findRepoRoot(): string {
  let dir = process.cwd();
  while (!existsSync(join(dir, 'l1-contracts', 'foundry.toml'))) {
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not locate repo root walking up from ${process.cwd()}`);
    }
    dir = parent;
  }
  return dir;
}

/** Deterministic bytes, so the fixture is stable across regenerations. */
function sample(label: string, length: number): Buffer {
  const out = Buffer.alloc(length);
  for (let i = 0; i * 32 < length; i++) {
    createHash('sha256')
      .update(`${label}/${i}`, 'utf8')
      .digest()
      .copy(out, i * 32);
  }
  return out;
}

/** A deterministic index message, used by the SIPA-tagged and differential vectors. */
function sampleIndexMessage(label: string, day: number, nonce: number): IndexMessage {
  const a = (BigInt(`0x${createHash('sha256').update(`${label}/a`).digest('hex')}`) % (P - 1n)) + 1n;
  const b = (BigInt(`0x${createHash('sha256').update(`${label}/b`).digest('hex')}`) % (P - 1n)) + 1n;
  const a1 = bn254.G1.Point.BASE.multiply(a).toAffine();
  const b2 = bn254.G2.Point.BASE.multiply(b).toAffine();
  return {
    chainId: 1n,
    registry: sample(`${label}/registry`, 20),
    node: sample(`${label}/node`, 32),
    a1,
    b2,
    day,
    nonce,
  };
}

/** The DLEQ conformance-vector inputs from Appendix A, which this file turns into a real hash-to-curve case. */
const APPENDIX_A: IndexMessage = {
  chainId: 1n,
  registry: Buffer.from('1111111111111111111111111111111111111111', 'hex'),
  node: Buffer.from('3333333333333333333333333333333333333333333333333333333333333333', 'hex'),
  a1: {
    x: 4312786488925573964619847916436127219510912864504589785209181363209026354996n,
    y: 16161347681839669251864665467703281411292235435048747094987907712909939880451n,
  },
  b2: {
    x: {
      c0: 10857046999023057135944570762232829481370756359578518086990519993285655852781n,
      c1: 11559732032986387107991004021392285783925812861821192530917403151452391805634n,
    },
    y: {
      c0: 8495653923123431417604973247489272438418190587263600148770280649306958101930n,
      c1: 4082367875863433681332203403145435568316851327593401208105741076214120093531n,
    },
  },
  day: 20000,
  nonce: 424242,
};

/** `u = +-1/2` are the only inputs that drive `tv1 * tv2` to zero and reach `inv0`'s zero branch. */
const HALF = (P + 1n) / 2n;

/** Output lengths the RFC set never reaches: neither 32 nor 128 exercises a partial final block. */
const PARTIAL_BLOCK_LENGTHS = [1, 31, 33, 100];

function buildFixture() {
  const expander = [
    ...RFC9380_XMD_VECTORS.map((v, i) => ({
      label: `rfc9380-k1-${i}`,
      dst: `0x${Buffer.from(RFC9380_XMD_DST, 'ascii').toString('hex')}`,
      msg: `0x${Buffer.from(v.msg, 'utf8').toString('hex')}`,
      lenInBytes: v.lenInBytes,
      uniformBytes: `0x${v.uniformBytes}`,
    })),
    ...PARTIAL_BLOCK_LENGTHS.map(lenInBytes => ({
      label: `partial-block-${lenInBytes}`,
      dst: `0x${Buffer.from(DST_INDEX_STRING, 'ascii').toString('hex')}`,
      msg: `0x${sample('expander/partial', 284).toString('hex')}`,
      lenInBytes,
      uniformBytes: `0x${Buffer.from(
        nobleExpandMessageXmd(sample('expander/partial', 284), DST_INDEX_STRING, lenInBytes, sha256),
      ).toString('hex')}`,
    })),
  ];

  const gnarkRo = GNARK_RO_VECTORS.map(v => ({
    msg: `0x${Buffer.from(v.msg, 'utf8').toString('hex')}`,
    u0: hex(v.u0),
    u1: hex(v.u1),
    q0: [hex(v.q0.x), hex(v.q0.y)],
    q1: [hex(v.q1.x), hex(v.q1.y)],
    p: [hex(v.p.x), hex(v.p.y)],
  }));

  // The straight-line map takes one of three candidate x values. Find a `u` for each, so every branch is covered.
  const branchSeen = new Map<number, bigint>();
  for (let i = 0; branchSeen.size < 3 && i < 1000; i++) {
    const u = BigInt(`0x${createHash('sha256').update(`branch/${i}`).digest('hex')}`) % P;
    const branch = mapToCurveBranch(u);
    if (!branchSeen.has(branch)) {
      branchSeen.set(branch, u);
    }
  }
  expect(branchSeen.size).toBe(3);

  const mapCases = [
    { label: 'zero', u: 0n },
    { label: 'inv0-zero-even-u', u: HALF },
    { label: 'inv0-zero-odd-u', u: P - HALF },
    { label: 'one', u: 1n },
    { label: 'max', u: P - 1n },
    ...[...branchSeen.entries()].map(([branch, u]) => ({ label: `branch-x${branch + 1}`, u })),
  ].map(c => {
    const q = mapToCurve(c.u);
    return { label: c.label, u: hex(c.u), q: [hex(q.x), hex(q.y)], branch: mapToCurveBranch(c.u) };
  });

  const appendixA = indexVector('appendix-a', APPENDIX_A);

  // Pitfall 1 of the specification: `P` must bind every registry value, not only the index. Each mutation below
  // changes exactly one field, and the Solidity test asserts the resulting point differs.
  const base = sampleIndexMessage('binding', 20000, 424242);
  const mutations = [
    { label: 'base', m: base },
    { label: 'chainId', m: { ...base, chainId: 2n } },
    { label: 'registry', m: { ...base, registry: sample('binding/registry-alt', 20) } },
    { label: 'node', m: { ...base, node: sample('binding/node-alt', 32) } },
    { label: 'a1', m: { ...base, a1: sampleIndexMessage('binding-alt', 0, 0).a1 } },
    { label: 'b2', m: { ...base, b2: sampleIndexMessage('binding-alt', 0, 0).b2 } },
    { label: 'day', m: { ...base, day: base.day + 1 } },
    { label: 'nonce', m: { ...base, nonce: base.nonce + 1 } },
  ].map(c => indexVector(c.label, c.m));

  const differential = Array.from({ length: DIFFERENTIAL_COUNT }, (_, i) =>
    indexVector(`differential-${i}`, sampleIndexMessage(`differential/${i}`, 20000 + i, i * 7919)),
  );

  return {
    expanderCount: expander.length,
    expander,
    notes:
      'Generated by yarn-project/resolver-lib/src/hash_to_g1.test.ts with OXIDE_GENERATE_TEST_DATA=1. ' +
      'Do not hand-edit. Suite: RFC 9380 BN254G1_XMD:SHA-256_SVDW_RO_, the random-oracle variant, with ' +
      'expand_message_xmd over SHA-256, m=1, k=128, L=48, count=2 and the straight-line Shallue-van de ' +
      'Woestijne map of Appendix F.1 at Z=1. Cofactor clearing is the identity. gnarkRo holds the published ' +
      'vectors of gnark-crypto v0.21.0 ecc/bn254/hash_vectors_test.go, which is the normative implementation. ' +
      'gnarkNu holds its EncodeToG1 vectors, which the specification forbids and which the port must not ' +
      'reproduce. Index messages are the 284-byte preimage: u256(chainId) || address20(registry) || ' +
      'node32(node) || g1(A1) || g2(B2) || u32(day) || u32(nonce), with each G2 coefficient emitting its ' +
      'imaginary limb before its real limb. expander holds the RFC 9380 Appendix K.1 conformance set for ' +
      'expand_message_xmd(SHA-256), plus output lengths that are not a multiple of the digest size, which the ' +
      'RFC set never reaches.',
    dstIndex: `0x${Buffer.from(DST_INDEX_STRING, 'ascii').toString('hex')}`,
    gnarkRoDst: `0x${Buffer.from(GNARK_RO_DST, 'ascii').toString('hex')}`,
    gnarkNuDst: `0x${Buffer.from(GNARK_NU_DST, 'ascii').toString('hex')}`,
    gnarkRo,
    gnarkNu: GNARK_NU_VECTORS.map(v => ({
      msg: `0x${Buffer.from(v.msg, 'utf8').toString('hex')}`,
      p: [hex(v.p.x), hex(v.p.y)],
    })),
    mapCount: mapCases.length,
    mapCases,
    appendixA,
    bindingCount: mutations.length,
    binding: mutations,
    differentialCount: differential.length,
    differential,
  };
}

/** Which candidate x the map selects for `u`: 0, 1 or 2. Only the fixture generator needs this. */
function mapToCurveBranch(u: bigint): number {
  const Fp = bn254.fields.Fp;
  let tv1 = Fp.mul(Fp.sqr(u), 4n);
  const tv2 = Fp.add(1n, tv1);
  tv1 = Fp.sub(1n, tv1);
  const prod = Fp.mul(tv1, tv2);
  const tv3 = prod === 0n ? 0n : Fp.inv(prod);
  const c3 = 0x16789af3a83522eb353c98fc6b36d713d5d8d1cc5dffffffan;
  const c2 = 0x183227397098d014dc2822db40c0ac2ecbc0b548b438e5469e10460b6c3e7ea3n;
  const tv4 = Fp.mul(Fp.mul(Fp.mul(u, tv1), tv3), c3);
  const g = (x: bigint) => Fp.add(Fp.mul(Fp.sqr(x), x), 3n);
  const square = (a: bigint) => a === 0n || Fp.pow(a, (P - 1n) / 2n) === 1n;
  if (square(g(Fp.sub(c2, tv4)))) {
    return 0;
  }
  if (square(g(Fp.add(c2, tv4)))) {
    return 1;
  }
  return 2;
}

function indexVector(label: string, m: IndexMessage) {
  const message = serializeIndexMessage(m);
  const [u0, u1] = hashToField(message, DST_INDEX_STRING);
  const p = hashToG1(message);
  return {
    label,
    message: `0x${message.toString('hex')}`,
    u0: hex(u0),
    u1: hex(u1),
    p: [hex(p.x), hex(p.y)],
  };
}

describe('hash to BN254 G1', () => {
  describe('the gnark-crypto vectors', () => {
    it.each(GNARK_RO_VECTORS.map((v, i) => [i, v] as const))('reproduces HashToG1 case %i', (_i, v) => {
      const message = Buffer.from(v.msg, 'utf8');
      const [u0, u1] = hashToField(message, GNARK_RO_DST);
      expect(u0).toBe(v.u0);
      expect(u1).toBe(v.u1);
      expect(mapToCurve(u0)).toEqual(v.q0);
      expect(mapToCurve(u1)).toEqual(v.q1);
      expect(hashToG1(message, GNARK_RO_DST)).toEqual(v.p);
    });

    it('does not reproduce the EncodeToG1 vectors, which the specification forbids', () => {
      for (const v of GNARK_NU_VECTORS) {
        const message = Buffer.from(v.msg, 'utf8');
        expect(hashToG1(message, GNARK_NU_DST)).not.toEqual(v.p);
      }
    });
  });

  describe('the expander', () => {
    it('reproduces the RFC 9380 Appendix K.1 vectors', () => {
      for (const v of RFC9380_XMD_VECTORS) {
        const actual = nobleExpandMessageXmd(Buffer.from(v.msg, 'utf8'), RFC9380_XMD_DST, v.lenInBytes, sha256);
        expect(Buffer.from(actual).toString('hex')).toBe(v.uniformBytes);
      }
    });
  });

  describe('the map', () => {
    it('returns a point on the curve for every branch', () => {
      const seen = new Set<number>();
      for (let i = 0; i < 200; i++) {
        const u = BigInt(`0x${createHash('sha256').update(`onCurve/${i}`).digest('hex')}`) % P;
        const q = mapToCurve(u);
        expect(bn254.fields.Fp.sqr(q.y)).toBe(
          bn254.fields.Fp.add(bn254.fields.Fp.mul(bn254.fields.Fp.sqr(q.x), q.x), 3n),
        );
        seen.add(mapToCurveBranch(u));
      }
      expect(seen.size).toBe(3);
    });

    it('reproduces the sign of u', () => {
      for (let i = 0; i < 64; i++) {
        const u = BigInt(`0x${createHash('sha256').update(`sign/${i}`).digest('hex')}`) % P;
        expect(mapToCurve(u).y & 1n).toBe(u & 1n);
      }
    });

    it('handles the inputs that send inv0 to zero', () => {
      // `tv1 * tv2 = 0` exactly at `u = +-1/2`. Both then give `tv4 = 0`, so `x1 = x2 = c2`.
      for (const u of [HALF, P - HALF]) {
        const q = mapToCurve(u);
        expect(q.x).toBe(0x183227397098d014dc2822db40c0ac2ecbc0b548b438e5469e10460b6c3e7ea3n);
        expect(q.y & 1n).toBe(u & 1n);
      }
    });

    it('rejects a non-canonical field element', () => {
      expect(() => mapToCurve(P)).toThrow('out of range');
    });
  });

  describe('the index message', () => {
    it('is exactly 284 bytes', () => {
      expect(serializeIndexMessage(APPENDIX_A).length).toBe(INDEX_MESSAGE_BYTES);
    });

    it('binds every field, so one response cannot deanonymise another user', () => {
      const base = sampleIndexMessage('binding', 20000, 424242);
      const point = (m: IndexMessage) => hashToG1(serializeIndexMessage(m));
      const p0 = point(base);
      const mutations: IndexMessage[] = [
        { ...base, chainId: 2n },
        { ...base, registry: sample('binding/registry-alt', 20) },
        { ...base, node: sample('binding/node-alt', 32) },
        { ...base, a1: sampleIndexMessage('binding-alt', 0, 0).a1 },
        { ...base, b2: sampleIndexMessage('binding-alt', 0, 0).b2 },
        { ...base, day: base.day + 1 },
        { ...base, nonce: base.nonce + 1 },
      ];
      for (const m of mutations) {
        expect(point(m)).not.toEqual(p0);
      }
    });

    it('rejects a mis-sized field', () => {
      expect(() => serializeIndexMessage({ ...APPENDIX_A, node: Buffer.alloc(31) })).toThrow('node is 31 bytes');
    });

    it('rejects a key that is not a canonical curve point', () => {
      const a1 = { ...APPENDIX_A.a1, y: P };
      const b2 = { ...APPENDIX_A.b2, y: { c0: 0n, c1: 0n } };
      expect(() => serializeIndexMessage({ ...APPENDIX_A, a1 })).toThrow('a1.y is not a canonical');
      expect(() => serializeIndexMessage({ ...APPENDIX_A, b2 })).toThrow('b2 is not a valid curve point');
    });
  });

  it('uses the shared domain separation tag', () => {
    expect(DST_INDEX_STRING).toBe('SIPA-V2-BN254G1_XMD:SHA-256_SVDW_RO_');
    expect(DST_INDEX_STRING.length).toBe(36);
  });

  it('matches the fixture the Solidity tests read', () => {
    const path = join(findRepoRoot(), 'l1-contracts', FIXTURE);
    const fixture = buildFixture();
    if (process.env.OXIDE_GENERATE_TEST_DATA) {
      writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
    }
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(fixture);
  });
});
