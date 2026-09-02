import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { TxHash, TxStatus } from '@aztec/stdlib/tx';

import type { CursorStore } from '@oxide/watcher-lib/cursor';
import { SqliteTransferEventStore, type TransferEventStore } from '@oxide/watcher-lib/event-store';
import { TransferIngester } from '@oxide/watcher-lib/ingester';
import { type SipaScreener, UnscreenableSipaError } from '@oxide/watcher-lib/sanctions';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { ResolverConfig } from './config.js';
import { SECONDS_PER_DAY } from './day.js';
import { LmdbResolverStore } from './lmdb_resolver_store.js';
import { InMemoryProofJobQueue } from './proof_job_queue.js';
import { type ResolutionRecord, type ResolverStore, SIPAState } from './resolver_store.js';
import type { ResolverTelemetry } from './resolver_telemetry.js';
import type { SipaBroadcaster } from './sipa_broadcaster.js';
import { SIPAWatcher } from './sipa_watcher.js';
import { record, seed } from './test_helpers.js';

const TOKEN = EthAddress.fromString('0x000000000000000000000000000000000000aaaa');
const FUNDER = EthAddress.fromString('0x000000000000000000000000000000000000000f');

/** Deterministic canonical hash of a height. */
const defaultHash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

/**
 * A client that reports the chain tip and canonical per-height block hashes; the watcher's L1 log scanning lives in
 * the (usually mocked) transfer ingester. `logs` feeds `getContractEvents` for tests that wire a real ingester.
 */
function fakeClient(opts: {
  tip: () => bigint;
  day?: number;
  logs?: () => { to: string; blockNumber: bigint }[];
}): PublicClient {
  return {
    getBlock: (args?: { blockNumber?: bigint }) => {
      const n = args?.blockNumber ?? opts.tip();
      return Promise.resolve({ number: n, hash: defaultHash(n), timestamp: BigInt(opts.day ?? 0) * SECONDS_PER_DAY });
    },
    getContractEvents: ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
      Promise.resolve(
        (opts.logs?.() ?? [])
          .filter(l => l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
          .map((l, i) => ({
            args: { from: FUNDER.toString(), to: l.to, value: 1n },
            blockNumber: l.blockNumber,
            transactionHash: `0x${'ab'.repeat(32)}` as Hex,
            logIndex: i,
          })),
      ),
  } as unknown as PublicClient;
}

/** Records `findRecipients`/prune calls; `funded` controls which candidates `findRecipients` reports as matched. */
function fakeTransferStore(funded: Set<string> = new Set()) {
  const findRecipientsCalls: EthAddress[][] = [];
  const pruneCalls: { cutoff: Date; keep: EthAddress[] }[] = [];
  const store = {
    findRecipients: jest.fn((_tokens: EthAddress[], candidates: EthAddress[]) => {
      findRecipientsCalls.push(candidates);
      return Promise.resolve(candidates.filter(c => funded.has(c.toString())));
    }),
    pruneObservedBefore: jest.fn((cutoff: Date, keep: EthAddress[] = []) => {
      pruneCalls.push({ cutoff, keep });
      return Promise.resolve(0);
    }),
  };
  return { store: store as unknown as TransferEventStore, findRecipientsCalls, pruneCalls };
}

function fakeTransferIngester() {
  const ingestCalls: bigint[] = [];
  const ingester = {
    ingestUpTo: jest.fn((chainTip: bigint) => {
      ingestCalls.push(chainTip);
      return Promise.resolve();
    }),
  };
  return { ingester: ingester as unknown as TransferIngester, ingestCalls };
}

/** Records broadcast calls instead of touching L2. `failNext` makes the next call reject, driving retry tests. */
class MockSipaBroadcaster {
  readonly broadcasted: ResolutionRecord[] = [];
  failNext?: Error;

  broadcast(record: ResolutionRecord): Promise<TxHash> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      return Promise.reject(err);
    }
    this.broadcasted.push(record);
    return Promise.resolve(TxHash.fromString('0xfeed'));
  }
}

const SIPA_A = EthAddress.fromString('0x0000000000000000000000000000000000000001');
const SIPA_B = EthAddress.fromString('0x0000000000000000000000000000000000000002');
const NOW = new Date('2026-08-22T12:34:56.789Z');

describe('SIPAWatcher', () => {
  let store: ResolverStore;
  let broadcaster: MockSipaBroadcaster;
  const config = { depositTokens: [TOKEN], pollIntervalMs: 1000, logScanWindow: 1000n } as ResolverConfig;

  beforeEach(async () => {
    store = await LmdbResolverStore.openEphemeral();
    broadcaster = new MockSipaBroadcaster();
  });
  afterEach(async () => {
    await store.close();
  });

  const pending = (): Promise<TxStatus> => Promise.resolve(TxStatus.PENDING);
  const clean: SipaScreener = { isSanctioned: () => Promise.resolve(false) };

  // The watcher only ever calls `broadcast`; cast the mock past the concrete broadcaster's private fields.
  const watcher = (opts: {
    publicClient: PublicClient;
    transferStore: TransferEventStore;
    transferIngester: TransferIngester;
    txStatus?: (txHash: TxHash) => Promise<TxStatus>;
    sipaScreener?: SipaScreener;
    telemetry?: ResolverTelemetry;
    now?: () => Date;
  }) =>
    new SIPAWatcher({
      config,
      store,
      publicClient: opts.publicClient,
      broadcaster: broadcaster as unknown as SipaBroadcaster,
      transferStore: opts.transferStore,
      transferIngester: opts.transferIngester,
      getTxStatus: opts.txStatus ?? pending,
      sipaScreener: opts.sipaScreener ?? clean,
      telemetry: opts.telemetry,
      now: opts.now ?? (() => NOW),
      log: createLogger('test'),
    });

  /** A real ingester wired like `ResolverService.create`: cursor in the resolver store, events in `transferStore`. */
  const realIngester = (publicClient: PublicClient, transferStore: TransferEventStore) => {
    const cursorStore: CursorStore = {
      get: () => store.getLastScannedBlock(),
      set: ref => store.setLastScannedBlock(ref.block, ref.hash),
    };
    return new TransferIngester({
      publicClient,
      cursorStore,
      tokens: config.depositTokens,
      window: config.logScanWindow,
      requireCursor: true,
      onEvents: events => transferStore.insert(events),
      onReorg: block => transferStore.deleteFromBlock(block),
    });
  };

  it('ingests to the chain tip and records a successful heartbeat when no transfers match', async () => {
    await seed(store, record(SIPA_A));
    const { store: transferStore, findRecipientsCalls } = fakeTransferStore();
    const { ingester, ingestCalls } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
    }).pollOnce();

    expect(ingestCalls).toEqual([42n]);
    expect(findRecipientsCalls).toEqual([[SIPA_A]]);
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.UNFUNDED);
    expect(await store.getWatcherHeartbeat()).toEqual(NOW);
  });

  it('flips a matched SIPA to funded and broadcasts it', async () => {
    await seed(store, record(SIPA_A));
    const { store: transferStore } = fakeTransferStore(new Set([SIPA_A.toString()]));
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
    }).pollOnce();

    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BROADCASTED);
    expect(broadcaster.broadcasted.map(r => r.sipa)).toEqual([SIPA_A]);
  });

  it('blocks a funded SIPA the screener flags instead of broadcasting it', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await seed(store, record(SIPA_B, { sipaState: SIPAState.FUNDED }));
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();
    const sipaScreener: SipaScreener = { isSanctioned: ({ sipa }) => Promise.resolve(sipa.equals(SIPA_A)) };

    await watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
      sipaScreener,
    }).pollOnce();

    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BLOCKED);
    expect((await store.getResolution(SIPA_B))!.sipaState).toBe(SIPAState.BROADCASTED);
    expect(broadcaster.broadcasted.map(r => r.sipa)).toEqual([SIPA_B]);
  });

  it('keeps a funded SIPA unbroadcast while screening fails, then broadcasts it once screening works', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();
    const isSanctioned = jest
      .fn<SipaScreener['isSanctioned']>()
      .mockRejectedValueOnce(new Error('rpc down'))
      .mockResolvedValueOnce(false);
    const w = watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
      sipaScreener: { isSanctioned },
    });

    await w.pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.FUNDED);
    expect(broadcaster.broadcasted).toEqual([]);

    await w.pollOnce();
    expect(broadcaster.broadcasted.map(r => r.sipa)).toEqual([SIPA_A]);
  });

  it('reports an unscreenable SIPA with its own outcome and keeps it funded', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();
    const broadcastOutcome = jest.fn();
    const telemetry = {
      broadcastOutcome,
      scanLag: jest.fn(),
      watcherPolled: jest.fn(),
      sipasFunded: jest.fn(),
      sipasExpired: jest.fn(),
    } as unknown as ResolverTelemetry;

    await watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
      sipaScreener: { isSanctioned: () => Promise.reject(new UnscreenableSipaError(SIPA_A, 'no funder')) },
      telemetry,
    }).pollOnce();

    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.FUNDED);
    expect(broadcaster.broadcasted).toEqual([]);
    expect(broadcastOutcome).toHaveBeenCalledWith('unscreenable');
  });

  it('records the heartbeat from a completed scan even when every broadcast fails', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
      sipaScreener: { isSanctioned: () => Promise.reject(new Error('rpc down')) },
    }).pollOnce();

    expect(broadcaster.broadcasted).toEqual([]);
    expect(await store.getWatcherHeartbeat()).toEqual(NOW);
  });

  it('heartbeats before start returns, so a gateway sees the watcher as live right away', async () => {
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();
    const w = watcher({ publicClient: fakeClient({ tip: () => 42n }), transferStore, transferIngester: ingester });

    await w.start();
    try {
      expect(await store.getWatcherHeartbeat()).toEqual(NOW);
    } finally {
      await w.stop();
    }
  });

  it('records no heartbeat when the scan itself fails', async () => {
    const { store: transferStore } = fakeTransferStore();
    const ingester = {
      ingestUpTo: () => Promise.reject(new Error('l1 rpc down')),
    } as unknown as TransferIngester;

    await expect(
      watcher({ publicClient: fakeClient({ tip: () => 42n }), transferStore, transferIngester: ingester }).pollOnce(),
    ).rejects.toThrow('l1 rpc down');

    expect(await store.getWatcherHeartbeat()).toBeUndefined();
  });

  it('seeds a fresh cursor at the finalized boundary below the tip', async () => {
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 1000n }),
      transferStore,
      transferIngester: ingester,
    }).initScanCursor();

    expect(await store.getLastScannedBlock()).toEqual({ block: 936n, hash: defaultHash(936n) });
  });

  it('clamps the seeded cursor to genesis on a chain shorter than the reorg depth', async () => {
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 10n }),
      transferStore,
      transferIngester: ingester,
    }).initScanCursor();

    expect((await store.getLastScannedBlock())!.block).toBe(0n);
  });

  it('leaves an existing cursor untouched', async () => {
    await store.setLastScannedBlock(10n, defaultHash(10n));
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 1000n }),
      transferStore,
      transferIngester: ingester,
    }).initScanCursor();

    expect((await store.getLastScannedBlock())!.block).toBe(10n);
  });

  it('leaves the cursor unset when L1 is unreachable', async () => {
    const down = { getBlock: () => Promise.reject(new Error('rpc down')) } as unknown as PublicClient;
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await expect(
      watcher({ publicClient: down, transferStore, transferIngester: ingester }).initScanCursor(),
    ).rejects.toThrow('rpc down');

    expect(await store.getLastScannedBlock()).toBeUndefined();
  });

  it('refuses to seed a cursor over existing resolutions', async () => {
    await seed(store, record(SIPA_A));
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await expect(
      watcher({
        publicClient: fakeClient({ tip: () => 1000n }),
        transferStore,
        transferIngester: ingester,
      }).initScanCursor(),
    ).rejects.toThrow(/1 unfunded SIPAs/);

    // Left unset, so a restart re-raises instead of papering over the stranded records.
    expect(await store.getLastScannedBlock()).toBeUndefined();
  });

  it('refuses to poll before the cursor is initialized', async () => {
    await seed(store, record(SIPA_A));
    const client = fakeClient({ tip: () => 1000n });
    const transferStore = await SqliteTransferEventStore.open(':memory:');
    try {
      const w = watcher({ publicClient: client, transferStore, transferIngester: realIngester(client, transferStore) });

      await expect(w.pollOnce()).rejects.toThrow(/scan cursor missing/);
    } finally {
      await transferStore.close();
    }
  });

  // The cursor is pinned before any SIPA is handed out, so a deposit is found however long the watcher takes to run
  // its first poll.
  it('finds a deposit made far below the tip of the first poll', async () => {
    let tip = 1000n;
    const logs: { to: string; blockNumber: bigint }[] = [];
    const client = fakeClient({ tip: () => tip, logs: () => logs });
    const transferStore = await SqliteTransferEventStore.open(':memory:');
    try {
      const w = watcher({ publicClient: client, transferStore, transferIngester: realIngester(client, transferStore) });

      await w.initScanCursor();
      await seed(store, record(SIPA_A)); // the gateway hands SIPA_A out just above the seeded cursor
      logs.push({ to: SIPA_A.toString(), blockNumber: 1001n });
      tip = 5000n; // the first poll only runs thousands of blocks later

      await w.pollOnce();

      expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BROADCASTED);
    } finally {
      await transferStore.close();
    }
  });

  it('still ingests but does not query for recipients when no records are unfunded', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    const { store: transferStore, findRecipientsCalls } = fakeTransferStore();
    const { ingester, ingestCalls } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
    }).pollOnce();

    expect(ingestCalls).toEqual([42n]);
    expect(findRecipientsCalls).toHaveLength(0);
  });

  it('broadcasts funded-unbroadcast records and marks them broadcast with the tx hash', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
    }).pollOnce();

    expect(broadcaster.broadcasted.map(r => r.sipa)).toEqual([SIPA_A]);
    const stored = (await store.getResolution(SIPA_A))!;
    expect(stored.sipaState).toBe(SIPAState.BROADCASTED);
    expect(stored.broadcastTxHash).toBe(TxHash.fromString('0xfeed').toString());
  });

  it('skips broadcasting unfunded and already-broadcast records', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.UNFUNDED }));
    await seed(store, record(SIPA_B, { sipaState: SIPAState.BROADCASTED }));
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 10n }),
      transferStore,
      transferIngester: ingester,
    }).pollOnce();

    expect(broadcaster.broadcasted).toHaveLength(0);
  });

  it('does not re-broadcast on a second poll (dedup)', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();
    const w = watcher({ publicClient: fakeClient({ tip: () => 42n }), transferStore, transferIngester: ingester });

    await w.pollOnce();
    await w.pollOnce();

    expect(broadcaster.broadcasted).toHaveLength(1);
  });

  it('retries broadcasting on the next poll after a failure', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    broadcaster.failNext = new Error('node down');
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();
    const w = watcher({ publicClient: fakeClient({ tip: () => 42n }), transferStore, transferIngester: ingester });

    await w.pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.FUNDED);

    await w.pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BROADCASTED);
    expect(broadcaster.broadcasted).toHaveLength(1);
  });

  it('reverts a dropped broadcast to funded and re-broadcasts it in the same poll', async () => {
    await seed(
      store,
      record(SIPA_A, { sipaState: SIPAState.BROADCASTED, broadcastTxHash: TxHash.fromString('0xdead').toString() }),
    );
    const dropped = (txHash: TxHash) =>
      Promise.resolve(txHash.equals(TxHash.fromString('0xdead')) ? TxStatus.DROPPED : TxStatus.PENDING);
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
      txStatus: dropped,
    }).pollOnce();

    const stored = (await store.getResolution(SIPA_A))!;
    expect(stored.sipaState).toBe(SIPAState.BROADCASTED);
    expect(stored.broadcastTxHash).toBe(TxHash.fromString('0xfeed').toString()); // fresh hash from the re-broadcast
    expect(broadcaster.broadcasted.map(r => r.sipa)).toEqual([SIPA_A]);
  });

  it('drops a finalized broadcast resolution and does not re-broadcast it', async () => {
    await seed(
      store,
      record(SIPA_A, { sipaState: SIPAState.BROADCASTED, broadcastTxHash: TxHash.fromString('0xbeef').toString() }),
    );
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
      txStatus: () => Promise.resolve(TxStatus.FINALIZED),
    }).pollOnce();

    expect(await store.getResolution(SIPA_A)).toBeUndefined();
    expect(broadcaster.broadcasted).toHaveLength(0);
  });

  it('prunes expired unfunded resolutions and ingested transfers on the startup poll', async () => {
    await seed(store, record(SIPA_A, { day: 1 }));
    await seed(store, record(SIPA_B, { day: 100 }));
    const { store: transferStore, pruneCalls } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 42n, day: 100 }),
      transferStore,
      transferIngester: ingester,
    }).pollOnce();

    expect(await store.getResolution(SIPA_A)).toBeUndefined();
    expect(await store.getResolution(SIPA_B)).toBeDefined();
    expect(pruneCalls).toHaveLength(1);
  });

  it('keeps the funder rows of funded and broadcasted resolutions out of the transfer prune', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await seed(
      store,
      record(SIPA_B, { sipaState: SIPAState.BROADCASTED, broadcastTxHash: TxHash.fromString('0xbeef').toString() }),
    );
    const { store: transferStore, pruneCalls } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();

    await watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
    }).pollOnce();

    expect(pruneCalls).toHaveLength(1);
    expect(new Set(pruneCalls[0].keep.map(a => a.toString()))).toEqual(new Set([SIPA_A.toString(), SIPA_B.toString()]));
  });

  it('reconciles broadcast resolutions only every 10th poll', async () => {
    await seed(
      store,
      record(SIPA_A, { sipaState: SIPAState.BROADCASTED, broadcastTxHash: TxHash.fromString('0xdead').toString() }),
    );
    let calls = 0;
    const counting = () => {
      calls++;
      return Promise.resolve(TxStatus.PENDING);
    };
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();
    const w = watcher({
      publicClient: fakeClient({ tip: () => 42n }),
      transferStore,
      transferIngester: ingester,
      txStatus: counting,
    });

    for (let i = 0; i < 11; i++) {
      await w.pollOnce();
    }
    expect(calls).toBe(2); // polls 0 and 10
  });
});

// ── Proof-cache upkeep ────────────────────────────────────────────────────────

const REGISTRY = EthAddress.fromString('0x00000000000000000000000000000000000000cc');
const USER_A = '0x00000000000000000000000000000000000000a1' as Address;
const USER_B = '0x00000000000000000000000000000000000000b2' as Address;

/** A client whose `NameClaimed` scan returns the given claims, and whose blocks hash deterministically. */
function registryClient(opts: { tip: bigint; day?: number; claims?: { user: Address; blockNumber: bigint }[] }) {
  const scans: { fromBlock: bigint; toBlock: bigint }[] = [];
  const client = {
    getBlock: (args?: { blockNumber?: bigint }) => {
      const n = args?.blockNumber ?? opts.tip;
      return Promise.resolve({ number: n, hash: defaultHash(n), timestamp: BigInt(opts.day ?? 0) * SECONDS_PER_DAY });
    },
    getContractEvents: ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      scans.push({ fromBlock, toBlock });
      return Promise.resolve(
        (opts.claims ?? [])
          .filter(c => c.blockNumber >= fromBlock && c.blockNumber <= toBlock)
          .map(c => ({ args: { userAddress: c.user }, blockNumber: c.blockNumber })),
      );
    },
  } as unknown as PublicClient;
  return { client, scans };
}

describe('SIPAWatcher proof-cache upkeep', () => {
  let store: ResolverStore;
  const config = {
    depositTokens: [TOKEN],
    pollIntervalMs: 1000,
    logScanWindow: 1000n,
    accountRegistryAddress: REGISTRY,
    registryStartBlock: 10n,
    sweepPageSize: 1,
  } as ResolverConfig;

  beforeEach(async () => {
    store = await LmdbResolverStore.openEphemeral();
  });
  afterEach(async () => {
    await store.close();
  });

  const poll = async (publicClient: PublicClient, proofJobQueue?: InMemoryProofJobQueue) => {
    const { store: transferStore } = fakeTransferStore();
    const { ingester } = fakeTransferIngester();
    const watcher = new SIPAWatcher({
      config,
      store,
      publicClient,
      broadcaster: new MockSipaBroadcaster() as unknown as SipaBroadcaster,
      transferStore,
      transferIngester: ingester,
      getTxStatus: () => Promise.resolve(TxStatus.PENDING),
      sipaScreener: { isSanctioned: () => Promise.resolve(false) },
      proofJobQueue,
      now: () => NOW,
      log: createLogger('test'),
    });
    await watcher.pollOnce();
    return watcher;
  };

  it('ingests NameClaimed users, posts a job each, and advances its own cursor', async () => {
    const queue = new InMemoryProofJobQueue();
    const { client, scans } = registryClient({
      tip: 42n,
      day: 5,
      claims: [
        { user: USER_A, blockNumber: 20n },
        { user: USER_B, blockNumber: 21n },
      ],
    });

    await poll(client, queue);

    expect(scans).toEqual([{ fromBlock: 10n, toBlock: 42n }]);
    expect(queue.posted).toEqual([USER_A, USER_B, USER_A]); // ingest posts both, then the sweep's first page
    expect(await store.pageKnownUsers(undefined, 10)).toEqual([USER_A, USER_B]);
    expect(await store.getRegistryCursor()).toEqual({ block: 42n, hash: defaultHash(42n) });
    // The deposit scan cursor is untouched by the registry scan.
    expect(await store.getLastScannedBlock()).toBeUndefined();
  });

  it('posts one page of known users per poll and restarts the sweep when the day changes', async () => {
    const queue = new InMemoryProofJobQueue();
    await store.upsertKnownUsers([
      { userAddress: USER_A, seenBlock: 1n },
      { userAddress: USER_B, seenBlock: 2n },
    ]);

    await poll(registryClient({ tip: 42n, day: 5 }).client, queue);
    expect(queue.posted).toEqual([USER_A]);
    expect(await store.getSweepCursor()).toEqual({ day: 5, afterUser: USER_A });

    await poll(registryClient({ tip: 42n, day: 5 }).client, queue);
    expect(queue.posted).toEqual([USER_A, USER_B]);

    // The set is covered: the rest of the day posts nothing more.
    await poll(registryClient({ tip: 42n, day: 5 }).client, queue);
    expect(queue.posted).toEqual([USER_A, USER_B]);

    // The next day starts over, so every user is refreshed once a day.
    await poll(registryClient({ tip: 42n, day: 6 }).client, queue);
    expect(queue.posted).toEqual([USER_A, USER_B, USER_A]);
    expect(await store.getSweepCursor()).toEqual({ day: 6, afterUser: USER_A });
  });

  it('does nothing at all without a queue, so the cache stays off until it is configured', async () => {
    const { client, scans } = registryClient({ tip: 42n, day: 5, claims: [{ user: USER_A, blockNumber: 20n }] });

    await poll(client);

    expect(scans).toEqual([]);
    expect(await store.getRegistryCursor()).toBeUndefined();
    expect(await store.pageKnownUsers(undefined, 10)).toEqual([]);
  });

  it('keeps watching deposits when the registry scan fails', async () => {
    const queue = new InMemoryProofJobQueue();
    const { client } = registryClient({ tip: 42n, day: 5 });
    const failing = {
      ...client,
      getBlock: client.getBlock.bind(client),
      getContractEvents: () => Promise.reject(new Error('rpc down')),
    } as unknown as PublicClient;

    await poll(failing, queue);

    // The heartbeat still landed: an upkeep failure must never stall the deposit watcher.
    expect(await store.getWatcherHeartbeat()).toEqual(NOW);
    expect(await store.getRegistryCursor()).toBeUndefined();
  });
});
