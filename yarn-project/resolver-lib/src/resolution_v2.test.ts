// Checks the SIPA resolution derivation against the recipient's independent route to the shared secret,
// and generates the vectors the Solidity module `ResolverV2.sol` is differential-tested against. Every
// intermediate byte string lands in the fixture. Run with OXIDE_GENERATE_TEST_DATA=1 to rewrite
// l1-contracts/test/fixtures/resolver_v2_vectors.json.
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { encodeDepositIntentV2Data, predictSIPALocally } from '@oxide/l1-contracts';
import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { describe, expect, it } from '@jest/globals';
import { keccak_256 as keccak256 } from '@noble/hashes/sha3.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { type G2Affine, R, g2Mul } from './bn254.js';
import { type ProofContext, serializeProofContext } from './dleq.js';
import {
  RESPONSE_BYTES,
  deriveResolutionAsRecipient,
  deriveResolutionV2,
  deriveSharedSecretAsRecipient,
  encodeResponseV2,
  proveResolutionV2,
} from './resolution_v2.js';

/** The deployment constants every transcript and CREATE2 derivation binds. The forge test etches the
 *  contracts at exactly these addresses (`deployCodeTo`), so the vectors verify on-chain unchanged. */
const DEPLOYMENT = {
  chainId: 31337n,
  registry: '0x1000000000000000000000000000000000000001',
  sipaFactory: '0x1000000000000000000000000000000000000002',
  depositSipaV2Implementation: '0x1000000000000000000000000000000000000003',
  oxidePortal: '0x1000000000000000000000000000000000000004',
  rollupVersion: 7n,
} as const;

type CaseInput = {
  name: string;
  node: string; // 32 bytes, no 0x
  a: bigint;
  b: bigint;
  /** The ENS name owner, the account the recovery commitment binds. */
  account: string;
  l2Address: bigint;
  day: number;
  nonce: number;
};

// Scalars 42 and 7 echo the PR-A registry fixtures; the edge cases pin nonce bounds and near-order scalars.
const CASES: CaseInput[] = [
  {
    name: 'baseline',
    node: '3333333333333333333333333333333333333333333333333333333333333333',
    a: 42n,
    b: 7n,
    account: '0x2000000000000000000000000000000000000001',
    l2Address: 0x0ead00000000000000000000000000000000000000000000000000000000bee0n,
    day: 20_000,
    nonce: 424_242,
  },
  {
    name: 'nonce zero',
    node: '4444444444444444444444444444444444444444444444444444444444444444',
    a: 2026n,
    b: 1729n,
    account: '0x2000000000000000000000000000000000000002',
    l2Address: 1n,
    day: 20_123,
    nonce: 0,
  },
  {
    name: 'nonce max, near-order scalars',
    node: '5555555555555555555555555555555555555555555555555555555555555555',
    a: R - 2n,
    b: R - 1n,
    account: '0x2000000000000000000000000000000000000003',
    l2Address: 0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20n,
    day: 20_124,
    nonce: MAX_NONCE - 1,
  },
  {
    name: 'generator keys, max l2Address',
    node: '6666666666666666666666666666666666666666666666666666666666666666',
    a: 1n,
    b: 1n,
    account: '0x2000000000000000000000000000000000000004',
    l2Address: R - 1n,
    day: 20_125,
    nonce: 1,
  },
];

const hex = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}`;
const bufHex = (b: Uint8Array) => `0x${Buffer.from(b).toString('hex')}`;

/** EIP-197 limb order (imaginary first), the registry's `G2Point` field order. */
const g2Limbs = (q: G2Affine) => [hex(q.x.c1), hex(q.x.c0), hex(q.y.c1), hex(q.y.c0)];

async function buildCase(input: CaseInput) {
  const node = Buffer.from(input.node, 'hex');
  const registry = Buffer.from(DEPLOYMENT.registry.slice(2), 'hex');
  const b2 = g2Mul(input.b);
  const a2 = g2Mul(input.a);

  const d = deriveResolutionV2({
    chainId: DEPLOYMENT.chainId,
    registry,
    node,
    a: input.a,
    b2,
    day: input.day,
    nonce: input.nonce,
  });

  // The scheme's load-bearing identity: the recipient reaches the same 384 bytes from `b` and the
  // registered A2, with no resolver response.
  expect(bufHex(deriveSharedSecretAsRecipient(input.b, a2, d.p))).toBe(bufHex(d.gtBytes));

  const recipientSide = deriveResolutionAsRecipient({
    chainId: DEPLOYMENT.chainId,
    registry,
    node,
    b: input.b,
    a1: d.a1,
    a2,
    day: input.day,
    nonce: input.nonce,
  });
  expect(bufHex(recipientSide.msg)).toBe(bufHex(d.msg));
  expect(bufHex(recipientSide.gtBytes)).toBe(bufHex(d.gtBytes));
  expect(recipientSide.sharedSecretSalt).toBe(d.sharedSecretSalt);

  // The same scalar salts both commitments: the recipient commitment hides the L2 address, the recovery
  // commitment hides the account that can recover the SIPA with its passkey.
  const recoveryCommitment = deriveRecoveryCommitment(new Fr(d.sharedSecretSalt), EthAddress.fromString(input.account));
  const recipientCommitment = await computeRecipientCommitment(
    new Fr(d.sharedSecretSalt),
    AztecAddress.fromBigIntUnsafe(input.l2Address),
  );

  const intentData = encodeDepositIntentV2Data(recipientCommitment.toString(), input.day, input.nonce);
  const intentHash = bufHex(keccak256(Buffer.from(intentData.slice(2), 'hex')));
  const expectedSipa = predictSIPALocally(DEPLOYMENT.sipaFactory, {
    implementation: DEPLOYMENT.depositSipaV2Implementation,
    intentHash: intentHash as `0x${string}`,
    recoveryCommitment: recoveryCommitment.toString(),
    rollupVersion: DEPLOYMENT.rollupVersion,
    resweepable: true,
  });
  const expectedSipaBytes = Buffer.from(expectedSipa.slice(2), 'hex');

  const ctx: ProofContext = {
    chainId: DEPLOYMENT.chainId,
    registry,
    node,
    a1: d.a1,
    b2,
    p: d.p,
    v: d.v,
    day: input.day,
    nonce: input.nonce,
    expectedSipa: expectedSipaBytes,
  };
  const ctxBytes = serializeProofContext(ctx);
  const proof = proveResolutionV2(input.a, ctx, d);
  const response = encodeResponseV2(d.v, proof, input.day, input.nonce, expectedSipaBytes);
  expect(response.length).toBe(RESPONSE_BYTES);

  return {
    name: input.name,
    node: bufHex(node),
    day: input.day,
    nonce: input.nonce,
    // Secrets, so the vectors are reproducible; the forge test never reads them.
    a: hex(input.a),
    b: hex(input.b),
    // The registry records: the operator pair, the user's B2 (EIP-197 imaginary-first limb order,
    // the registry's field order), the L2 address, and the name owner the forge test registers.
    a1: [hex(d.a1.x), hex(d.a1.y)],
    a2: g2Limbs(a2),
    b2: g2Limbs(b2),
    l2Address: hex(input.l2Address),
    account: input.account,
    // Every intermediate of section 6.12, in derivation order.
    msg: bufHex(d.msg),
    p: [hex(d.p.x), hex(d.p.y)],
    v: [hex(d.v.x), hex(d.v.y)],
    gtBytes: bufHex(d.gtBytes),
    sharedSecretSalt: hex(d.sharedSecretSalt),
    recipientCommitment: recipientCommitment.toString(),
    recoveryCommitment: recoveryCommitment.toString(),
    intentData,
    intentHash,
    expectedSipa: expectedSipa.toLowerCase(),
    ctx: bufHex(ctxBytes),
    c: hex(proof.c),
    z: hex(proof.z),
    response: bufHex(response),
  };
}

describe('SIPA v2 resolution derivation', () => {
  it('derives, proves and encodes every fixture case', async () => {
    const cases = [];
    for (const input of CASES) {
      cases.push(await buildCase(input));
    }
    expect(cases).toHaveLength(CASES.length);

    const fixture = {
      notes: [
        'Generated by yarn-project/resolver-lib/src/resolution_v2.test.ts with OXIDE_GENERATE_TEST_DATA=1.',
        'Do not hand-edit. The deployment block pins the addresses the forge test etches contracts at',
        '(deployCodeTo); every transcript and the CREATE2 derivation bind them. G2 points are',
        '[xIm, xRe, yIm, yRe] (EIP-197, the registry field order); G1 points are [x, y]. Each response is',
        'the exact 224-byte CCIP payload.',
      ].join(' '),
      deployment: {
        chainId: Number(DEPLOYMENT.chainId),
        registry: DEPLOYMENT.registry,
        sipaFactory: DEPLOYMENT.sipaFactory,
        depositSipaV2Implementation: DEPLOYMENT.depositSipaV2Implementation,
        oxidePortal: DEPLOYMENT.oxidePortal,
        rollupVersion: Number(DEPLOYMENT.rollupVersion),
      },
      count: cases.length,
      cases,
    };

    const file = join(findRepoRoot(), 'l1-contracts', 'test', 'fixtures', 'resolver_v2_vectors.json');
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
      throw new Error('repo root not found');
    }
    dir = parent;
  }
  return dir;
}
