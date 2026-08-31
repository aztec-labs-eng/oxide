// `computeResolveResponse` against a stubbed registry and a real LMDB store: the v2 derivation wiring, the
// byte-determinism the design requires for a fixed `(a, counter)`, and the section 6.5 commit ordering. The
// derivation itself is differential-tested against `ResolverV2.sol` in resolver-lib and l1-contracts.
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { encodeDepositIntentV2Data, predictSIPALocally } from '@oxide/l1-contracts';
import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { g1Mul, g2Mul } from '@oxide/resolver-lib/bn254.js';
import { serializeProofContext, verifyDleq } from '@oxide/resolver-lib/dleq.js';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { resolutionNonce } from '@oxide/resolver-lib/resolution_index.js';
import {
  RESPONSE_V2_BYTES,
  deriveRecoveryAddressV2,
  deriveResolutionV2,
  deriveSharedSecretAsRecipient,
} from '@oxide/resolver-lib/resolution_v2.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { describe, expect, it } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  hexToBytes,
  keccak256,
  sliceHex,
  toBytes,
  toHex,
} from 'viem';

import type { ResolverConfig } from './config.js';
import { type GatewayDeps, computeResolveResponse } from './gateway.js';
import { LmdbResolverStore } from './lmdb_resolver_store.js';
import type { ResolverStore } from './resolver_store.js';

const CHAIN_ID = 31337n;
const REGISTRY = '0x1000000000000000000000000000000000000001' as Address;
// Only the permanent NameRegistry is bound into the transcripts; the metadata registry is just a read hop.
const METADATA_REGISTRY = '0x1000000000000000000000000000000000000006' as Address;
const SIPA_FACTORY = '0x1000000000000000000000000000000000000002' as Address;
const DEPOSIT_SIPA_V2_IMPLEMENTATION = '0x1000000000000000000000000000000000000003' as Address;
const OXIDE_PORTAL = '0x1000000000000000000000000000000000000004' as Address;
const RESOLVER_V2_MODULE = '0x1000000000000000000000000000000000000006' as Address;
const USER_ADDRESS = '0x1000000000000000000000000000000000000007' as Address;
const NAME_HASH = keccak256(toBytes('namehash(alice.oxide.eth)'));
const ROLLUP_VERSION = 7n;

// The operator scalar `a` and the user scalar `b` behind the stubbed records; the same pair as the shared fixtures.
const A = 42n;
const B = 7n;
const NONCE_MASTER = new Uint8Array(32).fill(0x33);
const USER_L2_ADDRESS = '0x0ead00000000000000000000000000000000000000000000000000000000bee0' as Hex;
const USER_SECP_SECRET = new Uint8Array(32).fill(7);
const USER_SECP_KEY = Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(USER_SECP_SECRET, false));

// Fixed block timestamp: midday of day 20000.
const TIMESTAMP = 20_000n * 86_400n + 43_200n;
const DAY = 20_000;

const b2 = g2Mul(B);
const a2 = g2Mul(A);
const a1 = g1Mul(A);

/** Stubs every chain read `computeResolveResponse` makes with the fixed records above. */
function stubPublicClient(): PublicClient {
  return {
    getBlock: () => Promise.resolve({ timestamp: TIMESTAMP }),
    getChainId: () => Promise.resolve(Number(CHAIN_ID)),
    readContract: ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case 'ownerOf':
          return Promise.resolve(USER_ADDRESS);
        case 'accountMetadataRegistry':
          return Promise.resolve(METADATA_REGISTRY);
        case 'hasUserRecord':
          return Promise.resolve(true);
        case 'getUserRecord':
          return Promise.resolve({
            l2Address: USER_L2_ADDRESS,
            rollupVersion: ROLLUP_VERSION,
            publicKey: USER_SECP_KEY.toCoordinates(),
            bn254Key: { xIm: b2.x.c1, xRe: b2.x.c0, yIm: b2.y.c1, yRe: b2.y.c0 },
            resolverOperator: USER_ADDRESS,
          });
        case 'resolverOperators':
          return Promise.resolve([
            USER_SECP_KEY.toCoordinates(),
            { x: a1.x, y: a1.y },
            { xIm: a2.x.c1, xRe: a2.x.c0, yIm: a2.y.c1, yRe: a2.y.c0 },
            USER_L2_ADDRESS,
            'http://localhost/{sender}/{data}.json',
            OXIDE_PORTAL,
          ]);
        case 'resolver':
          return Promise.resolve(RESOLVER_V2_MODULE);
        // The gateway asks the factory for the pool's blessed v2 implementation, not the module.
        case 'implementationFor':
          return Promise.resolve(DEPOSIT_SIPA_V2_IMPLEMENTATION);
        default:
          return Promise.reject(new Error(`unexpected readContract: ${functionName}`));
      }
    },
  } as unknown as PublicClient;
}

function testConfig(scalar = A): ResolverConfig {
  return {
    mode: 'all',
    resolverBn254Secret: scalar,
    resolverKeyG1: g1Mul(scalar),
    resolverKeyG2: g2Mul(scalar),
    nonceMasterKey: NONCE_MASTER,
    nameRegistryAddress: { toString: () => REGISTRY },
    sipaFactoryAddress: { toString: () => SIPA_FACTORY },
  } as unknown as ResolverConfig;
}

function makeDeps(store: ResolverStore, config = testConfig()): GatewayDeps {
  return {
    config,
    store,
    publicClient: stubPublicClient(),
    rateLimiter: { allow: () => Promise.resolve(true) },
    log: createLogger('oxide:resolver:gateway:test'),
    resolve: computeResolveResponse,
    knownSenders: new Set<string>(),
    now: () => new Date(),
    flushAfterEachRequest: false,
  };
}

describe('computeResolveResponse', () => {
  it('is byte-identical for a fixed (a, counter) and verifies against the reference derivation', async () => {
    const storeA = await LmdbResolverStore.openEphemeral();
    const storeB = await LmdbResolverStore.openEphemeral();
    try {
      const response = await computeResolveResponse(makeDeps(storeA), NAME_HASH);
      const repeat = await computeResolveResponse(makeDeps(storeB), NAME_HASH);
      expect(repeat).toBe(response);
      expect(hexToBytes(response).length).toBe(RESPONSE_V2_BYTES);

      // Both stores handed out counter 0, so the response carries the FF1 nonce of counter 0.
      const registry = hexToBytes(REGISTRY);
      const node = hexToBytes(NAME_HASH);
      const { nonce } = resolutionNonce({
        master: NONCE_MASTER,
        chainId: CHAIN_ID,
        registry,
        node,
        day: DAY,
        counter: 0,
      });
      expect(nonce).toBeLessThan(MAX_NONCE);

      // Recompute every field of the 224-byte response from the reference derivation.
      const derivation = deriveResolutionV2({ chainId: CHAIN_ID, registry, node, a: A, b2, day: DAY, nonce });
      const commitmentScalar = derivation.commitmentScalar;
      const recipientCommitment = bytesToHex(
        (
          await computeRecipientCommitment(new Fr(commitmentScalar), AztecAddress.fromStringUnsafe(USER_L2_ADDRESS))
        ).toBuffer(),
      );
      const recoveryAddress = bytesToHex(deriveRecoveryAddressV2(USER_SECP_KEY, derivation.recoveryTweak));
      const sipa = predictSIPALocally(SIPA_FACTORY, {
        implementation: DEPOSIT_SIPA_V2_IMPLEMENTATION,
        intentHash: keccak256(encodeDepositIntentV2Data(recipientCommitment, DAY, nonce)),
        recoveryAddress: recoveryAddress as Address,
        rollupVersion: ROLLUP_VERSION,
        resweepable: true,
      });

      expect(BigInt(sliceHex(response, 0, 32))).toBe(derivation.v.x);
      expect(BigInt(sliceHex(response, 32, 64))).toBe(derivation.v.y);
      expect(Number(BigInt(sliceHex(response, 128, 160)))).toBe(DAY);
      expect(Number(BigInt(sliceHex(response, 160, 192)))).toBe(nonce);
      expect(BigInt(sliceHex(response, 192, 224))).toBe(BigInt(sipa));

      // The DLEQ proof verifies over the reconstructed 432-byte context, so the on-chain verifier will accept it.
      const proof = { c: BigInt(sliceHex(response, 64, 96)), z: BigInt(sliceHex(response, 96, 128)) };
      const ctx = serializeProofContext({
        chainId: CHAIN_ID,
        registry,
        node,
        a1,
        b2,
        p: derivation.p,
        v: derivation.v,
        day: DAY,
        nonce,
        expectedSipa: hexToBytes(sipa),
      });
      expect(verifyDleq(a1, derivation.p, derivation.v, proof, ctx)).toBe(true);

      // The recipient reaches the same secret from its own key (section 6.13) — the note stays derivable.
      expect(deriveSharedSecretAsRecipient(B, a2, derivation.p).equals(derivation.gtBytes)).toBe(true);

      // The persisted record carries what the watcher and broadcaster need.
      const record = await storeA.getResolution(EthAddress.fromString(sipa));
      expect(record).toBeDefined();
      expect(record!.recipientCommitment).toBe(recipientCommitment);
      expect(record!.commitmentScalar).toBe(toHex(commitmentScalar, { size: 32 }));
      expect(record!.recoveryAddress.toString()).toBe(recoveryAddress);
      expect(record!.day).toBe(DAY);
      expect(record!.nonce).toBe(nonce);
      expect(record!.rollupVersion).toBe(ROLLUP_VERSION);
    } finally {
      await storeA.close();
      await storeB.close();
    }
  });

  it('consumes the counter even when persisting the record fails (commit precedes the response)', async () => {
    const store = await LmdbResolverStore.openEphemeral();
    try {
      const failing = new Proxy(store, {
        get: (target, prop, receiver) =>
          prop === 'putResolution'
            ? () => Promise.reject(new Error('injected store failure'))
            : Reflect.get(target, prop, receiver),
      }) as ResolverStore;
      await expect(computeResolveResponse(makeDeps(failing), NAME_HASH)).rejects.toThrow('injected store failure');

      // The failed resolve burned counter 0; the retry proceeds from counter 1 and serves its nonce.
      const response = await computeResolveResponse(makeDeps(store), NAME_HASH);
      const { nonce } = resolutionNonce({
        master: NONCE_MASTER,
        chainId: CHAIN_ID,
        registry: hexToBytes(REGISTRY),
        node: hexToBytes(NAME_HASH),
        day: DAY,
        counter: 1,
      });
      expect(Number(BigInt(sliceHex(response, 160, 192)))).toBe(nonce);
    } finally {
      await store.close();
    }
  });

  it('fails closed when the registered operator keys do not match the configured scalar', async () => {
    const store = await LmdbResolverStore.openEphemeral();
    try {
      const deps = makeDeps(store, testConfig(43n));
      await expect(computeResolveResponse(deps, NAME_HASH)).rejects.toThrow(
        'registered operator BN254 keys do not match',
      );
    } finally {
      await store.close();
    }
  });
});
