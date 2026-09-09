import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { Logger } from '@aztec/foundation/log';
import { BlockHash } from '@aztec/stdlib/block';
import { TxHash } from '@aztec/stdlib/tx';
import type { Tx } from '@aztec/stdlib/tx';

import { encodeDepositIntentData, encodeIntentPayload } from '@oxide/l1-contracts';
import { packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { keccak256 } from 'viem';

import { LogRecorder, OPERATOR_LEVELS } from '../log_recorder.js';
import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import { LogCursorSources, type StateStore } from '../state/types.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { sipaBroadcastEventSelector } from './sipa_broadcast.js';
import { SIPASyncer, broadcastAnchorL1Block } from './sipa_syncer.js';

const BROADCASTER = AztecAddress.fromBigIntUnsafe(7n);
const REGISTRY = EthAddress.random();
const SIPA_FACTORY = EthAddress.random();
const IMPLEMENTATION = EthAddress.random();
const RECOVERY = EthAddress.random();
const POOL = EthAddress.random();
const RESOLVER = EthAddress.random();
const SIPA = EthAddress.random();
const TX_HASH = TxHash.random();
const BROADCAST_BLOCK = 5;
const L1_TIP = 4_321n;
const L1_TIP_TIMESTAMP = 1_700_000_000n;
// Twenty L1 slots before the tip, so the anchor lands twenty blocks below it.
const L2_BROADCAST_TIMESTAMP = L1_TIP_TIMESTAMP - 240n;
const BROADCAST_ANCHOR = L1_TIP - 20n;

// A deposit intent: intentData is the abi-encoded recipient commitment, proofs empty.
const INTENT_DATA = encodeDepositIntentData(`0x${'ab'.repeat(32)}`);
const INTENT_PAYLOAD = encodeIntentPayload(INTENT_DATA, '0x');
const INTENT_HASH = keccak256(INTENT_DATA);

async function fakeTx(): Promise<Tx> {
  const selector = await sipaBroadcastEventSelector();
  const { bytesLen, fields } = packIntentPayload(Buffer.from(INTENT_PAYLOAD.slice(2), 'hex'));
  const values = [
    selector.toField(),
    IMPLEMENTATION.toField(),
    RECOVERY.toField(),
    POOL.toField(),
    new Fr(1n),
    new Fr(bytesLen),
    ...fields,
  ];
  return { publicFunctionCalldata: [{ values }] } as unknown as Tx;
}

function fakeNode(head: number, proven: number, opts: { txAvailable?: boolean; blockDataAvailable?: boolean } = {}) {
  return {
    getBlockData: jest.fn(() =>
      Promise.resolve(
        opts.blockDataAvailable === false
          ? undefined
          : { header: { globalVariables: { timestamp: L2_BROADCAST_TIMESTAMP } } },
      ),
    ),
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

function fakePublicClient() {
  return {
    readContract: jest.fn(() => Promise.resolve(SIPA.toString())),
    getBlock: jest.fn(() => Promise.resolve({ number: L1_TIP, timestamp: L1_TIP_TIMESTAMP })),
  } as any;
}

function fakeResolverReader(inScope: boolean): ResolverRegistryReader {
  return {
    inScopePools: () =>
      Promise.resolve({
        match: () => (inScope ? { inScope: true, resolver: RESOLVER.toString() } : { inScope: false }),
      }),
  } as unknown as ResolverRegistryReader;
}

function buildSyncer(
  store: StateStore,
  node: AztecNode,
  inScope = true,
  publicClient = fakePublicClient(),
  blessedSIPAImplementations: EthAddress[] = [IMPLEMENTATION],
  logger?: Logger,
): SIPASyncer {
  return new SIPASyncer({
    node,
    publicClient,
    store,
    resolverReader: fakeResolverReader(inScope),
    registry: REGISTRY,
    sipaFactory: SIPA_FACTORY,
    sipaBroadcaster: BROADCASTER,
    blessedSIPAImplementations,
    rollupVersion: 4n,
    networkName: 'rollup-4',
    logger,
  });
}

const CURSOR_KEY = {
  source: LogCursorSources.sipaBroadcaster,
  networkName: 'rollup-4',
  address: BROADCASTER,
} as const;

describe('SIPASyncer', () => {
  it('recovers the SIPA and its intent payload, committing only the proven cursor', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, fakeNode(10, 4)).runOnce();
      expect(discovered).toBe(1);

      const known = await store.getKnownSIPA(SIPA);
      expect(known).toMatchObject({
        sipa: SIPA,
        implementation: IMPLEMENTATION,
        depositPool: POOL,
        rollupVersion: 4n,
        resolver: RESOLVER,
        resweepable: true,
        l2LogId: `5:${TX_HASH.toString()}:0`,
      });
      // The intent hash and the opaque payload the sweep is rebuilt from are both persisted.
      expect(known?.intentHash?.toString()).toBe(INTENT_HASH);
      expect(`0x${known!.intentPayload.toString('hex')}`).toBe(INTENT_PAYLOAD);

      await expect(store.getL2Cursor(CURSOR_KEY)).resolves.toMatchObject({ blockNumber: 4n });
    });
  });

  it('anchors a discovered SIPA to its L2 broadcast, reading the L1 tip once per poll', async () => {
    await withStore(async store => {
      const publicClient = fakePublicClient();
      await buildSyncer(store, fakeNode(10, 4), true, publicClient).runOnce();

      await expect(store.getKnownSIPA(SIPA)).resolves.toMatchObject({ broadcastL1Block: BROADCAST_ANCHOR });
      expect(publicClient.getBlock).toHaveBeenCalledTimes(1);
    });
  });

  it('does not read the L1 tip when there is no broadcast to process', async () => {
    await withStore(async store => {
      const publicClient = fakePublicClient();
      await buildSyncer(store, fakeNode(10, 6), true, publicClient).runOnce();

      expect(publicClient.getBlock).not.toHaveBeenCalled();
    });
  });

  it('leaves the cursor where it is when the L2 block data the anchor needs is missing', async () => {
    await withStore(async store => {
      const syncer = buildSyncer(store, fakeNode(10, 4, { blockDataAvailable: false }));

      await expect(syncer.runOnce()).rejects.toThrow('cannot anchor the funder screen');

      await expect(store.getKnownSIPA(SIPA)).resolves.toBeUndefined();
      await expect(store.getL2Cursor(CURSOR_KEY)).resolves.toBeUndefined();
    });
  });

  describe('broadcastAnchorL1Block', () => {
    const tip = { number: 1_000n, timestamp: 12_000n };

    it('counts whole slots back from the tip, rounding away from the tip', () => {
      expect(broadcastAnchorL1Block(tip, 12_000n - 240n)).toBe(980n);
      expect(broadcastAnchorL1Block(tip, 12_000n - 241n)).toBe(979n);
    });

    it('never returns a block above the tip', () => {
      expect(broadcastAnchorL1Block(tip, 12_000n)).toBe(1_000n);
      expect(broadcastAnchorL1Block(tip, 99_000n)).toBe(1_000n);
    });

    it('clamps at genesis for a timestamp older than the whole chain', () => {
      expect(broadcastAnchorL1Block(tip, 0n)).toBe(0n);
    });
  });

  it('predicts the address with (implementation, intentHash)', async () => {
    await withStore(async store => {
      const publicClient = fakePublicClient();
      const syncer = new SIPASyncer({
        node: fakeNode(10, 4),
        publicClient,
        store,
        resolverReader: fakeResolverReader(true),
        registry: REGISTRY,
        sipaFactory: SIPA_FACTORY,
        sipaBroadcaster: BROADCASTER,
        blessedSIPAImplementations: [IMPLEMENTATION],
        rollupVersion: 4n,
        networkName: 'rollup-4',
      });
      await syncer.runOnce();
      // predictSIPA's contract args are [implementation, intentHash, recoveryAddress, rollupVersion, depositPool,
      // resweepable].
      const call = (publicClient.readContract as jest.Mock).mock.calls[0][0] as { args: unknown[] };
      expect((call.args[0] as string).toLowerCase()).toBe(IMPLEMENTATION.toString().toLowerCase());
      expect(call.args[1]).toBe(INTENT_HASH);
    });
  });

  it('re-scans the unproven window and is idempotent on the SIPA', async () => {
    await withStore(async store => {
      await expect(buildSyncer(store, fakeNode(10, 4)).runOnce()).resolves.toBe(1);
      await expect(buildSyncer(store, fakeNode(10, 4)).runOnce()).resolves.toBe(0);
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(1);
    });
  });

  it('logs a discovery at info on the first sight and at debug on a re-sight', async () => {
    await withStore(async store => {
      const recorder = new LogRecorder();
      const logger = recorder.logger('sipa-syncer');

      await buildSyncer(store, fakeNode(10, 4), true, fakePublicClient(), [IMPLEMENTATION], logger).runOnce();
      await buildSyncer(store, fakeNode(10, 4), true, fakePublicClient(), [IMPLEMENTATION], logger).runOnce();

      const discoveries = recorder.lines.filter(line => line.event === 'sipa_discovered');
      expect(discoveries.map(line => line.level)).toEqual(['info', 'debug']);
      expect(recorder.countByEvent(OPERATOR_LEVELS)['sipa_discovered']).toBe(1);
    });
  });

  it('skips a broadcast whose implementation is not blessed', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, fakeNode(10, 4), true, fakePublicClient(), [
        EthAddress.random(),
      ]).runOnce();
      expect(discovered).toBe(0);
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(0);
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

  it('clamps the cursor to head when the proven tip overtakes it', async () => {
    await withStore(async store => {
      await buildSyncer(store, fakeNode(10, 12)).runOnce();
      await expect(store.getL2Cursor(CURSOR_KEY)).resolves.toMatchObject({ blockNumber: 10n });
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-sipa-sync-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
