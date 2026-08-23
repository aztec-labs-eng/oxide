import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockHash } from '@aztec/stdlib/block';
import { TxHash } from '@aztec/stdlib/tx';
import type { Tx } from '@aztec/stdlib/tx';

import { type RegistrationSweepPayload, encodeRegistrationSweepPayload } from '@oxide/l1-contracts';
import { packRegistrationPayload } from '@oxide/oxide-lib/registration_broadcast.js';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { keccak256 } from 'viem';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import { LogCursorSources, type StateStore } from '../state/types.js';
import { registrationSipaEventSelector } from './registration_broadcast.js';
import { RegistrationSIPASyncer } from './registration_sipa_syncer.js';
import type { ResolverRegistryReader } from './resolver_registry.js';

const BROADCASTER = AztecAddress.fromBigIntUnsafe(7n);
const REGISTRY = EthAddress.random();
const RECIPIENT_COMMITMENT = Fr.random();
const RECOVERY = EthAddress.random();
const POOL = EthAddress.random();
const FEE_STORE = EthAddress.random();
const RESOLVER = EthAddress.random();
const SIPA = EthAddress.random();
const TX_HASH = TxHash.random();
const BROADCAST_BLOCK = 5;

const SWEEP: RegistrationSweepPayload = {
  registrationData: `0x${'ab'.repeat(256)}`,
  consentSig: `0x${'cd'.repeat(65)}`,
  domainAuth: { nonce: 7n, deadline: 111n, signature: `0x${'ef'.repeat(65)}` },
  feeWaiver: { nonce: 0n, deadline: 0n, signature: '0x' },
};
const REGISTRATION = keccak256(SWEEP.registrationData);

async function fakeTx(): Promise<Tx> {
  const selector = await registrationSipaEventSelector();
  const payload = Buffer.from(encodeRegistrationSweepPayload(SWEEP).slice(2), 'hex');
  const { bytesLen, fields } = packRegistrationPayload(payload);
  const values = [
    selector.toField(),
    RECIPIENT_COMMITMENT,
    RECOVERY.toField(),
    POOL.toField(),
    FEE_STORE.toField(),
    new Fr(1n),
    new Fr(bytesLen),
    ...fields,
  ];
  return { publicFunctionCalldata: [{ values }] } as unknown as Tx;
}

function fakeNode(head: number, proven: number, opts: { txAvailable?: boolean } = {}) {
  return {
    getBlockNumber: jest.fn((status?: string) => Promise.resolve(status === 'proven' ? proven : head)),
    getPublicLogsByTags: jest.fn((query: { fromBlock: number; toBlock: number }) => {
      const logs =
        query.fromBlock <= BROADCAST_BLOCK && query.toBlock > BROADCAST_BLOCK
          ? [{ logData: [Fr.random()], txHash: TX_HASH, blockNumber: BROADCAST_BLOCK, blockHash: BlockHash.random() }]
          : [];
      return Promise.resolve([logs]);
    }),
    getTxByHash: jest.fn(() => Promise.resolve(opts.txAvailable === false ? undefined : fakeTx())),
  } as unknown as AztecNode;
}

const fakePublicClient = () => ({ readContract: jest.fn(() => Promise.resolve(SIPA.toString())) }) as any;

function fakeResolverReader(inScope: boolean): ResolverRegistryReader {
  return {
    inScopePools: () =>
      Promise.resolve({
        match: () => (inScope ? { inScope: true, resolver: RESOLVER.toString() } : { inScope: false }),
      }),
  } as unknown as ResolverRegistryReader;
}

function buildSyncer(store: StateStore, node: AztecNode, inScope = true): RegistrationSIPASyncer {
  return new RegistrationSIPASyncer({
    node,
    publicClient: fakePublicClient(),
    store,
    resolverReader: fakeResolverReader(inScope),
    registry: REGISTRY,
    sipaBroadcaster: BROADCASTER,
    rollupVersion: 4n,
    networkName: 'rollup-4',
  });
}

const CURSOR_KEY = {
  source: LogCursorSources.registrationBroadcaster,
  networkName: 'rollup-4',
  address: BROADCASTER,
} as const;

describe('RegistrationSIPASyncer', () => {
  it('recovers the registration SIPA and its sweep payload, committing only the proven cursor', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, fakeNode(10, 4)).runOnce();
      expect(discovered).toBe(1);

      const known = await store.getKnownSIPA(SIPA);
      expect(known).toMatchObject({
        sipa: SIPA,
        depositPool: POOL,
        depositFeeStore: FEE_STORE,
        rollupVersion: 4n,
        resolver: RESOLVER,
        resweepable: true,
        l2LogId: `5:${TX_HASH.toString()}:0`,
      });
      // The commitment and the payload the 7-arg sweep is rebuilt from are both persisted.
      expect(known?.registration?.toString()).toBe(REGISTRATION);
      const stored = `0x${known!.registrationPayload!.toString('hex')}`;
      expect(stored).toBe(encodeRegistrationSweepPayload(SWEEP));

      await expect(store.getL2Cursor(CURSOR_KEY)).resolves.toMatchObject({ blockNumber: 4n });
    });
  });

  it('predicts the address with the registration commitment', async () => {
    await withStore(async store => {
      const publicClient = fakePublicClient();
      const syncer = new RegistrationSIPASyncer({
        node: fakeNode(10, 4),
        publicClient,
        store,
        resolverReader: fakeResolverReader(true),
        registry: REGISTRY,
        sipaBroadcaster: BROADCASTER,
        rollupVersion: 4n,
        networkName: 'rollup-4',
      });
      await syncer.runOnce();
      // predictSIPA's contract args are [recipientCommitment, recoveryAddress, rollupVersion, depositPool,
      // depositFeeStore, resweepable, registration] — the registration commitment is the seventh (index 6).
      const call = (publicClient.readContract as jest.Mock).mock.calls[0][0] as { args: unknown[] };
      expect(call.args[6]).toBe(REGISTRATION);
    });
  });

  it('re-scans the unproven window without re-fetching known broadcast txs', async () => {
    await withStore(async store => {
      const node = fakeNode(10, 4);
      const syncer = buildSyncer(store, node);
      await expect(syncer.runOnce()).resolves.toBe(1);
      // The second poll re-scans the same unproven window. The guard recognises the already-recovered broadcast, so
      // its tx is neither re-fetched from the node nor re-counted as discovered.
      await expect(syncer.runOnce()).resolves.toBe(0);
      expect((node.getTxByHash as jest.Mock).mock.calls).toHaveLength(1);
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(1);
    });
  });

  it('skips a pool that is not in scope', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, fakeNode(10, 4), false).runOnce();
      expect(discovered).toBe(0);
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(0);
    });
  });

  it('loses the payload gracefully when the node no longer holds the tx', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, fakeNode(10, 4, { txAvailable: false })).runOnce();
      expect(discovered).toBe(0);
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(0);
      await expect(store.getL2Cursor(CURSOR_KEY)).resolves.toMatchObject({ blockNumber: 4n });
    });
  });

  it('bootstraps a fresh cursor at the proven tip instead of scanning history', async () => {
    await withStore(async store => {
      // The broadcast (block 5) is below the proven tip (6): its payload is pruned, so a fresh store skips it.
      const node = fakeNode(10, 6);
      const discovered = await buildSyncer(store, node).runOnce();
      expect(discovered).toBe(0);
      expect((node.getTxByHash as jest.Mock).mock.calls).toHaveLength(0);
      await expect(store.getL2Cursor(CURSOR_KEY)).resolves.toMatchObject({ blockNumber: 6n });
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-registration-sync-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
