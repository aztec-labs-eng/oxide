import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';

import { describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { ResolverConfig } from './config.js';
import type { IssueResolution } from './gateway.js';
import { LmdbResolverStore } from './lmdb_resolver_store.js';
import { type ProverDeps, parseProofJob, runProofJob } from './prover_runner.js';
import type { NameRegistration } from './registry_reads.js';
import { contextHash } from './resolution_context.js';
import type { ResolverStore } from './resolver_store.js';
import { record } from './test_helpers.js';

const REGISTRY = EthAddress.fromString('0x00000000000000000000000000000000000000cc');
const USER = '0x00000000000000000000000000000000000000dd' as Address;
const OPERATOR = '0x00000000000000000000000000000000000000ee' as Address;
const NAME_HASH = '0x00000000000000000000000000000000000000000000000000000000deadbeef' as Hex;
const DAY = 20_000;
/** The operator key this service holds. A user pointed at any other key is not ours to prove for. */
const OUR_KEY = { x: 3n, y: 4n };
const L2_ADDRESS = `0x${'11'.repeat(32)}` as Hex;
/** A checksummed address with letters in it, so a case change is observable. */
const MIXED_CASE_USER = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed' as Address;

function fakeClient(opts: { registered?: boolean; operatorKey?: { x: bigint; y: bigint } } = {}): PublicClient {
  const user = {
    nameHash: opts.registered === false ? `0x${'00'.repeat(32)}` : NAME_HASH,
    l2Address: L2_ADDRESS,
    rollupVersion: 1n,
    publicKey: { x: 1n, y: 2n },
    resolverOperator: OPERATOR,
    resolver: OPERATOR,
  };
  return {
    readContract: ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case 'getUser':
          return Promise.resolve(user);
        case 'resolverOperators':
          return Promise.resolve([
            opts.operatorKey ?? OUR_KEY,
            L2_ADDRESS,
            'https://gateway.example',
            OPERATOR,
            OPERATOR,
          ]);
        default:
          return Promise.reject(new Error(`unexpected readContract: ${functionName}`));
      }
    },
    getBlock: () => Promise.resolve({ timestamp: BigInt(DAY) * 86_400n }),
  } as unknown as PublicClient;
}

const registration = (): NameRegistration => ({
  userAddress: USER,
  user: {
    nameHash: NAME_HASH,
    l2Address: L2_ADDRESS,
    rollupVersion: 1n,
    publicKey: { x: 1n, y: 2n },
    resolverOperator: OPERATOR,
    resolver: OPERATOR,
  },
  resolverOperator: {
    publicKey: OUR_KEY,
    l2Address: L2_ADDRESS,
    url: 'https://gateway.example',
    oxidePortal: OPERATOR,
    depositFeeStore: OPERATOR,
  },
});

describe('parseProofJob', () => {
  it('reads the user address and rejects anything else', () => {
    expect(parseProofJob(JSON.stringify({ userAddress: USER }))).toBe(USER);
    // Rows are keyed by the address string the registry returns, which is checksummed: a lowercase job must key the
    // same rows a resolve pops, not a parallel set nothing reads.
    expect(parseProofJob(JSON.stringify({ userAddress: MIXED_CASE_USER.toLowerCase() }))).toBe(MIXED_CASE_USER);
    expect(() => parseProofJob(JSON.stringify({ userAddress: 'not-an-address' }))).toThrow('proof job must be');
    expect(() => parseProofJob(JSON.stringify({}))).toThrow('proof job must be');
  });
});

describe('runProofJob', () => {
  const deps = (store: ResolverStore, publicClient: PublicClient, issued: number[]): ProverDeps => {
    const issue: IssueResolution = (_deps, _registration, day) => {
      issued.push(day);
      return Promise.resolve({
        record: record(EthAddress.fromString(`0x${(day % 1000).toString(16).padStart(40, '0')}`), { day }),
        response: `0x${day.toString(16)}` as Hex,
      });
    };
    return {
      config: { accountRegistryAddress: REGISTRY, resolverPublicKey: OUR_KEY } as unknown as ResolverConfig,
      store,
      publicClient,
      issue,
      log: createLogger('test'),
    };
  };

  it('fills the current day and the next one, so midnight rebuilds nothing', async () => {
    const store = await LmdbResolverStore.openEphemeral();
    try {
      const issued: number[] = [];
      expect(await runProofJob(deps(store, fakeClient(), issued), USER)).toBe('filled');
      expect(issued).toEqual([DAY, DAY + 1]);

      const context = contextHash(registration());
      expect(await store.popCachedProof(USER, DAY, context)).toBe(`0x${DAY.toString(16)}`);
      expect(await store.popCachedProof(USER, DAY + 1, context)).toBe(`0x${(DAY + 1).toString(16)}`);
    } finally {
      await store.close();
    }
  });

  it('proves nothing a second time: the slot claim absorbs a duplicate delivery', async () => {
    const store = await LmdbResolverStore.openEphemeral();
    try {
      const issued: number[] = [];
      await runProofJob(deps(store, fakeClient(), issued), USER);
      expect(await runProofJob(deps(store, fakeClient(), issued), USER)).toBe('skipped');
      expect(issued).toEqual([DAY, DAY + 1]);
    } finally {
      await store.close();
    }
  });

  it('skips a user the registry does not know', async () => {
    const store = await LmdbResolverStore.openEphemeral();
    try {
      const issued: number[] = [];
      expect(await runProofJob(deps(store, fakeClient({ registered: false }), issued), USER)).toBe('skipped');
      expect(issued).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('skips a user another operator serves', async () => {
    const store = await LmdbResolverStore.openEphemeral();
    try {
      const issued: number[] = [];
      const client = fakeClient({ operatorKey: { x: 9n, y: 9n } });
      expect(await runProofJob(deps(store, client, issued), USER)).toBe('skipped');
      expect(issued).toEqual([]);
    } finally {
      await store.close();
    }
  });
});
