// Checks the DLEQ prover against the SIPA v2 conformance vector and RFC 6979,
// and generates the vectors the Solidity verifier is tested against. Run with
// OXIDE_GENERATE_TEST_DATA=1 to rewrite l1-contracts/test/fixtures/dleq_vectors.json.
import { DST_DLEQ } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { describe, expect, it } from '@jest/globals';
import { expand_message_xmd as nobleExpandMessageXmd } from '@noble/curves/abstract/hash-to-curve.js';
import { bn254 } from '@noble/curves/bn254.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { type G1Affine, R, g1Mul, g2Mul } from './bn254.js';
import { DST_DLEQ_STRING, type ProofContext, proveDleq, serializeProofContext, verifyDleq } from './dleq.js';
import { g1 } from './encodings.js';
import { DST_INDEX_STRING, hashToG1, serializeIndexMessage } from './hash_to_g1.js';
import { hashToScalar } from './hash_to_scalar.js';
import { rfc6979Nonce } from './rfc6979.js';

/** The secp256k1 group order: a second modulus for the hash-to-scalar conformance cases. */
const N_SECP = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

// The conformance vector. `P = [17]g1` is supplied directly, so it is not a hash-to-curve
// vector, and `B2 = g2`.
const CONFORMANCE_VECTOR = {
  a: 42n,
  chainId: 1n,
  registry: Buffer.from('1111111111111111111111111111111111111111', 'hex'),
  node: Buffer.from('3333333333333333333333333333333333333333333333333333333333333333', 'hex'),
  day: 20000,
  nonce: 424242,
  expectedSipa: Buffer.from('2222222222222222222222222222222222222222', 'hex'),
  a1: {
    x: 4312786488925573964619847916436127219510912864504589785209181363209026354996n,
    y: 16161347681839669251864665467703281411292235435048747094987907712909939880451n,
  },
  p: {
    x: 12852522211178622728088728121177131998585782282560100422041774753646305409836n,
    y: 15918672909255108529698304535345707578139606904951176064731093256171019744261n,
  },
  v: {
    x: 8789530020798369726097878531765454566144275451021150601593941656700225075605n,
    y: 15229925274868344308118299939768253264169436094477243810968543320324157201350n,
  },
  h1: '202e038d9671edf196c7fc4013294aae3271377c01a285401bbd3b2ab005e9fa',
  t: 3882788106853848396789613051544540479873081592717278377791682256190745719153n,
  t1: {
    x: 3625707359560139532126009983975043814804022489357707529800050192216143978904n,
    y: 2608944157230591769402656111272900570526445279786272534219762418097675862248n,
  },
  t2: {
    x: 857766038900136468810639980723500912604348347462431611656199830946887600277n,
    y: 10842264538424315642112845057048931636485380149035755136002574390945252060408n,
  },
  expand: '84189fa8b702288f826d7d8a31626301ad871182540664f6e127460fa0e806f14d5e59c4f69a26734cde27efb35557de',
  c: 17674091507340912667288374313773412402107232211670676577814300807080951164044n,
  z: 1994373772636822866523538891280508357732444868740526960253373810013205758023n,
  ctx: '0000000000000000000000000000000000000000000000000000000000000001111111111111111111111111111111111111111133333333333333333333333333333333333333333333333333333333333333330988f35db6971fd77c8f9afdae27f7fb355577586de4c517537d17882f9b3f3423baffa63fafc8c67007390a6e6dd52860b4a8ae95f49905d52cdb2c3b4cb203198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c21800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa1c6a451060210f3baad93fe1631753751da9857edae0468e8e4bee7dd33cfb2c2331a64aa86c50d2d1e0237893ef7744a77228881ce73fcc2ad555a37d4ab405136eb29c25e16557ca4c446010f375411c35068601722f650348531e1f8c399521abd50d0a5f2d76e2df150bb6ad006467528268494d1d82c4ed57ffbc03dbc600004e20000679322222222222222222222222222222222222222222',
} as const;

function appendixContext(): ProofContext {
  return {
    chainId: CONFORMANCE_VECTOR.chainId,
    registry: CONFORMANCE_VECTOR.registry,
    node: CONFORMANCE_VECTOR.node,
    a1: CONFORMANCE_VECTOR.a1,
    b2: g2Mul(1n),
    p: CONFORMANCE_VECTOR.p,
    v: CONFORMANCE_VECTOR.v,
    day: CONFORMANCE_VECTOR.day,
    nonce: CONFORMANCE_VECTOR.nonce,
    expectedSipa: CONFORMANCE_VECTOR.expectedSipa,
  };
}

function mulG1(point: G1Affine, k: bigint): G1Affine {
  return bn254.G1.Point.fromAffine(point).multiply(k).toAffine();
}

/** Deterministic nonzero scalars, so the fixture is stable across regenerations. */
function sampleScalar(label: string): bigint {
  for (let i = 0; ; i++) {
    const digest = createHash('sha256').update(`${label}/${i}`, 'utf8').digest('hex');
    const value = BigInt(`0x${digest}`) % R;
    if (value !== 0n) {
      return value;
    }
  }
}

function sampleBytes(label: string, length: number): Buffer {
  const chunks: Buffer[] = [];
  for (let i = 0; chunks.length * 32 < length; i++) {
    chunks.push(createHash('sha256').update(`${label}/${i}`, 'utf8').digest());
  }
  return Buffer.concat(chunks).subarray(0, length);
}

describe('the appendix A conformance vector', () => {
  const ctx = serializeProofContext(appendixContext());

  it('starts from the stated points', () => {
    expect(g1Mul(CONFORMANCE_VECTOR.a)).toEqual(CONFORMANCE_VECTOR.a1);
    expect(g1Mul(17n)).toEqual(CONFORMANCE_VECTOR.p);
    expect(mulG1(CONFORMANCE_VECTOR.p, CONFORMANCE_VECTOR.a)).toEqual(CONFORMANCE_VECTOR.v);
  });

  it('reproduces the 432-byte context', () => {
    expect(ctx.toString('hex')).toBe(CONFORMANCE_VECTOR.ctx);
  });

  it('reproduces every intermediate of the proof', () => {
    const h1 = sha256(Buffer.concat([Buffer.from('SIPA-V2-DLEQ-NONCE-v1', 'ascii'), ctx]));
    expect(Buffer.from(h1).toString('hex')).toBe(CONFORMANCE_VECTOR.h1);

    const t = rfc6979Nonce(R, CONFORMANCE_VECTOR.a, h1);
    expect(t).toBe(CONFORMANCE_VECTOR.t);
    expect(g1Mul(t)).toEqual(CONFORMANCE_VECTOR.t1);
    expect(mulG1(CONFORMANCE_VECTOR.p, t)).toEqual(CONFORMANCE_VECTOR.t2);

    const challengeMsg = Buffer.concat([ctx, g1(CONFORMANCE_VECTOR.t1, 'T1'), g1(CONFORMANCE_VECTOR.t2, 'T2')]);
    expect(challengeMsg.length).toBe(560);
    const expanded = nobleExpandMessageXmd(challengeMsg, DST_DLEQ, 48, sha256);
    expect(Buffer.from(expanded).toString('hex')).toBe(CONFORMANCE_VECTOR.expand);
    expect(hashToScalar(challengeMsg, R, DST_DLEQ_STRING)).toBe(CONFORMANCE_VECTOR.c);
  });

  it('proves and verifies', () => {
    const proof = proveDleq(CONFORMANCE_VECTOR.a, CONFORMANCE_VECTOR.p, ctx);
    expect(proof.c).toBe(CONFORMANCE_VECTOR.c);
    expect(proof.z).toBe(CONFORMANCE_VECTOR.z);
    expect(verifyDleq(CONFORMANCE_VECTOR.a1, CONFORMANCE_VECTOR.p, CONFORMANCE_VECTOR.v, proof, ctx)).toBe(true);
  });
});

describe('rejection', () => {
  const ctx = serializeProofContext(appendixContext());
  const proof = { c: CONFORMANCE_VECTOR.c, z: CONFORMANCE_VECTOR.z };

  it('rejects a flipped bit in every context field', () => {
    // One offset inside each field: chainId, registry, node, A1, B2, P, V, day, nonce, expectedSIPA.
    for (const offset of [0, 51, 83, 147, 275, 339, 403, 407, 411, 431]) {
      const mutated = Buffer.from(ctx);
      mutated[offset] ^= 0x01;
      expect(verifyDleq(CONFORMANCE_VECTOR.a1, CONFORMANCE_VECTOR.p, CONFORMANCE_VECTOR.v, proof, mutated)).toBe(false);
    }
  });

  it('rejects swapped G2 coefficients', () => {
    const mutated = Buffer.from(ctx);
    ctx.copy(mutated, 148, 180, 212);
    ctx.copy(mutated, 180, 148, 180);
    expect(verifyDleq(CONFORMANCE_VECTOR.a1, CONFORMANCE_VECTOR.p, CONFORMANCE_VECTOR.v, proof, mutated)).toBe(false);
  });

  it('rejects a truncated and an extended context', () => {
    expect(
      verifyDleq(CONFORMANCE_VECTOR.a1, CONFORMANCE_VECTOR.p, CONFORMANCE_VECTOR.v, proof, ctx.subarray(0, 431)),
    ).toBe(false);
    expect(
      verifyDleq(
        CONFORMANCE_VECTOR.a1,
        CONFORMANCE_VECTOR.p,
        CONFORMANCE_VECTOR.v,
        proof,
        Buffer.concat([ctx, Buffer.from([0])]),
      ),
    ).toBe(false);
  });

  it('rejects non-canonical and mutated scalars', () => {
    expect(
      verifyDleq(
        CONFORMANCE_VECTOR.a1,
        CONFORMANCE_VECTOR.p,
        CONFORMANCE_VECTOR.v,
        { c: R, z: CONFORMANCE_VECTOR.z },
        ctx,
      ),
    ).toBe(false);
    expect(
      verifyDleq(
        CONFORMANCE_VECTOR.a1,
        CONFORMANCE_VECTOR.p,
        CONFORMANCE_VECTOR.v,
        { c: CONFORMANCE_VECTOR.c, z: R },
        ctx,
      ),
    ).toBe(false);
    expect(
      verifyDleq(
        CONFORMANCE_VECTOR.a1,
        CONFORMANCE_VECTOR.p,
        CONFORMANCE_VECTOR.v,
        { c: (CONFORMANCE_VECTOR.c + 1n) % R, z: CONFORMANCE_VECTOR.z },
        ctx,
      ),
    ).toBe(false);
    expect(
      verifyDleq(
        CONFORMANCE_VECTOR.a1,
        CONFORMANCE_VECTOR.p,
        CONFORMANCE_VECTOR.v,
        { c: CONFORMANCE_VECTOR.c, z: (CONFORMANCE_VECTOR.z + 1n) % R },
        ctx,
      ),
    ).toBe(false);
  });

  it('rejects an invalid, an infinity and a swapped V', () => {
    expect(
      verifyDleq(
        CONFORMANCE_VECTOR.a1,
        CONFORMANCE_VECTOR.p,
        { x: CONFORMANCE_VECTOR.v.x + 1n, y: CONFORMANCE_VECTOR.v.y },
        proof,
        ctx,
      ),
    ).toBe(false);
    expect(verifyDleq(CONFORMANCE_VECTOR.a1, CONFORMANCE_VECTOR.p, { x: 0n, y: 0n }, proof, ctx)).toBe(false);
    expect(verifyDleq(CONFORMANCE_VECTOR.a1, CONFORMANCE_VECTOR.p, CONFORMANCE_VECTOR.a1, proof, ctx)).toBe(false);
  });
});

describe('rfc6979', () => {
  it('reproduces the RFC 6979 appendix A.2.5 P-256 nonce', () => {
    // ECDSA, P-256 + SHA-256, message "sample".
    const q = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const x = 0xc9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721n;
    const h1 = sha256(Buffer.from('sample', 'ascii'));
    expect(rfc6979Nonce(q, x, h1)).toBe(0xa6e3c57dd01abe90086538398355dd4c3b17aa873382b0f24d6129493d8aad60n);
  });

  it('rejects a private integer outside [1, q - 1]', () => {
    expect(() => rfc6979Nonce(R, 0n, new Uint8Array(32))).toThrow('out of range');
    expect(() => rfc6979Nonce(R, R, new Uint8Array(32))).toThrow('out of range');
  });
});

describe('the fixture', () => {
  const hex = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`;
  const built = [
    {
      a: CONFORMANCE_VECTOR.a,
      context: appendixContext(),
    },
    ...[1, 2, 3].map(i => {
      const a = sampleScalar(`dleq/a/${i}`);
      const index = {
        chainId: BigInt(i),
        registry: sampleBytes(`dleq/registry/${i}`, 20),
        node: sampleBytes(`dleq/node/${i}`, 32),
        a1: g1Mul(a),
        b2: g2Mul(sampleScalar(`dleq/b/${i}`)),
        day: 20000 + i,
        nonce: 777 * i,
      };
      const p = hashToG1(serializeIndexMessage(index), DST_INDEX_STRING);
      const context: ProofContext = {
        ...index,
        p,
        v: mulG1(p, a),
        expectedSipa: sampleBytes(`dleq/sipa/${i}`, 20),
      };
      return { a, context };
    }),
  ].map(({ a, context }) => {
    const ctx = serializeProofContext(context);
    return { context, ctx, proof: proveDleq(a, context.p, ctx) };
  });

  const cases = built.map(({ context, ctx, proof }) => ({
    ctx: `0x${ctx.toString('hex')}`,
    a1: [hex(context.a1.x), hex(context.a1.y)],
    p: [hex(context.p.x), hex(context.p.y)],
    v: [hex(context.v.x), hex(context.v.y)],
    c: hex(proof.c),
    z: hex(proof.z),
  }));

  const hashToScalarCases = [
    { message: Buffer.alloc(0), dst: DST_DLEQ_STRING, q: R },
    { message: Buffer.from('abc', 'ascii'), dst: DST_INDEX_STRING, q: N_SECP },
    { message: sampleBytes('dleq/hash-to-scalar', 600), dst: DST_DLEQ_STRING, q: N_SECP },
  ].map(({ message, dst, q }) => ({
    msg: `0x${message.toString('hex')}`,
    dst: `0x${Buffer.from(dst, 'ascii').toString('hex')}`,
    q: hex(q),
    out: hex(hashToScalar(message, q, dst)),
  }));

  const fixture = {
    notes: [
      'Generated by yarn-project/resolver-lib/src/dleq.test.ts with OXIDE_GENERATE_TEST_DATA=1. Do not hand-edit.',
      'cases[0] is the SIPA v2 Appendix A conformance vector; the DST is the generated DST_DLEQ constant.',
      'Each ctx is the exact 432-byte proof context; c and z are canonical BN254 scalars.',
    ].join(' '),
    count: cases.length,
    cases,
    hashToScalar: hashToScalarCases,
  };

  it('holds proofs that verify', () => {
    expect(cases).toHaveLength(4);
    expect(cases[0].c).toBe(hex(CONFORMANCE_VECTOR.c));
    expect(cases[0].z).toBe(hex(CONFORMANCE_VECTOR.z));
    // `proveDleq` no longer self-verifies, so a generated vector is only sound if the verifier accepts it here.
    for (const { context, ctx, proof } of built) {
      expect(verifyDleq(context.a1, context.p, context.v, proof, ctx)).toBe(true);
    }
  });

  it('matches the committed fixture', () => {
    const file = join(findRepoRoot(), 'l1-contracts', 'test', 'fixtures', 'dleq_vectors.json');
    if (process.env['OXIDE_GENERATE_TEST_DATA'] === '1') {
      writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
    }
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(JSON.parse(JSON.stringify(fixture)));
  });
});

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
