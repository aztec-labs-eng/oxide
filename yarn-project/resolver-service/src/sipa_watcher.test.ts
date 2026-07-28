import { createLogger } from '@aztec/foundation/log';
import { TxHash, TxStatus } from '@aztec/stdlib/tx';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { ResolverConfig } from './config.js';
import { SECONDS_PER_DAY } from './day.js';
import { type ResolutionRecord, ResolverStore, SIPAState } from './resolver_store.js';
import type { SipaBroadcaster } from './sipa_broadcaster.js';
import { SIPAWatcher } from './sipa_watcher.js';
import { record, seed } from './test_helpers.js';

const TOKEN = '0x000000000000000000000000000000000000aaaa' as Address;

/** Deterministic canonical hash of a height; tests override `hashAt` above a fork to simulate a reorg. */
const defaultHash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

/** Seeds the persisted cursor at height `n` with its canonical hash, mirroring a prior poll that scanned up to `n`. */
async function seedCursor(store: ResolverStore, n: bigint): Promise<void> {
  await store.setLastScannedBlock(n, defaultHash(n));
}

/**
 * A PublicClient that reports `tip()` as the chain tip, Transfers to any recipient in `funded`, and a per-height
 * block hash via `hashAt`. `getBlock()` with no arg returns the tip; `onScan` receives the `fromBlock` of each transfer
 * scan so tests can assert the rescan range. `fundedAt` pins the Transfers to one height, so a scan only sees them when
 * its range covers that height; without it they show up in every range. The tip's timestamp lands on `day` (default 0,
 * so pruning is a no-op).
 */
function fakeClient(opts: {
  tip: () => bigint;
  funded?: Set<string>;
  fundedAt?: bigint;
  onScan?: (from: bigint) => void;
  hashAt?: (n: bigint) => Hex;
  day?: number;
}): PublicClient {
  const funded = opts.funded ?? new Set<string>();
  const hashAt = opts.hashAt ?? defaultHash;
  return {
    getBlock: ({ blockNumber }: { blockNumber?: bigint } = {}) => {
      const n = blockNumber ?? opts.tip();
      return Promise.resolve({ number: n, hash: hashAt(n), timestamp: BigInt(opts.day ?? 0) * SECONDS_PER_DAY });
    },
    getContractEvents: ({
      args,
      fromBlock,
      toBlock,
    }: {
      args: { to: Address[] };
      fromBlock: bigint;
      toBlock: bigint;
    }) => {
      opts.onScan?.(fromBlock);
      const covered = opts.fundedAt === undefined || (fromBlock <= opts.fundedAt && opts.fundedAt <= toBlock);
      const hits = covered ? args.to.filter(to => funded.has(to.toLowerCase())) : [];
      return Promise.resolve(hits.map(to => ({ args: { to } })));
    },
  } as unknown as PublicClient;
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

const SIPA_A = '0x0000000000000000000000000000000000000001' as Address;
const SIPA_B = '0x0000000000000000000000000000000000000002' as Address;

describe('SIPAWatcher', () => {
  let store: ResolverStore;
  let broadcaster: MockSipaBroadcaster;
  const config = { depositTokens: [TOKEN], pollIntervalMs: 1000, logScanWindow: 1000n } as ResolverConfig;

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
    broadcaster = new MockSipaBroadcaster();
  });
  afterEach(async () => {
    await store.close();
  });

  const pending = (): Promise<TxStatus> => Promise.resolve(TxStatus.PENDING);

  // The watcher only ever calls `broadcast`; cast the mock past the concrete broadcaster's private fields.
  const watcher = (publicClient: PublicClient, txStatus: (txHash: TxHash) => Promise<TxStatus> = pending) =>
    new SIPAWatcher({
      config,
      store,
      publicClient,
      broadcaster: broadcaster as unknown as SipaBroadcaster,
      getTxStatus: txStatus,
      log: createLogger('test'),
    });

  it('flips an observed transfer to funded, broadcasts it, and advances the last scanned block', async () => {
    await seed(store, record(SIPA_A));
    await seedCursor(store, 10n);
    const funded = new Set<string>();
    let tip = 42n;
    const w = watcher(fakeClient({ tip: () => tip, funded }));

    await w.pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.UNFUNDED);
    expect((await store.getLastScannedBlock())!.block).toBe(42n);

    funded.add(SIPA_A.toLowerCase());
    tip = 50n;
    await w.pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BROADCASTED);
    expect(broadcaster.broadcasted.map(r => r.sipa)).toEqual([SIPA_A]);
    expect((await store.getLastScannedBlock())!.block).toBe(50n);
  });

  it('seeds a fresh cursor at the finalized boundary below the tip', async () => {
    await watcher(fakeClient({ tip: () => 1000n })).initScanCursor();

    expect(await store.getLastScannedBlock()).toEqual({ block: 936n, hash: defaultHash(936n) });
  });

  it('clamps the seeded cursor to genesis on a chain shorter than the reorg depth', async () => {
    await watcher(fakeClient({ tip: () => 10n })).initScanCursor();

    expect((await store.getLastScannedBlock())!.block).toBe(0n);
  });

  it('leaves an existing cursor untouched', async () => {
    await seedCursor(store, 10n);

    await watcher(fakeClient({ tip: () => 1000n })).initScanCursor();

    expect((await store.getLastScannedBlock())!.block).toBe(10n);
  });

  it('leaves the cursor unset when L1 is unreachable', async () => {
    const down = { getBlock: () => Promise.reject(new Error('rpc down')) } as unknown as PublicClient;

    await expect(watcher(down).initScanCursor()).rejects.toThrow('rpc down');

    expect(await store.getLastScannedBlock()).toBeUndefined();
  });

  it('refuses to seed a cursor over existing resolutions', async () => {
    await seed(store, record(SIPA_A));

    await expect(watcher(fakeClient({ tip: () => 1000n })).initScanCursor()).rejects.toThrow(/1 unfunded SIPAs/);

    // Left unset, so a restart re-raises instead of papering over the stranded records.
    expect(await store.getLastScannedBlock()).toBeUndefined();
  });

  it('refuses to poll before the cursor is initialized', async () => {
    await seed(store, record(SIPA_A));

    await expect(watcher(fakeClient({ tip: () => 1000n })).pollOnce()).rejects.toThrow(/scan cursor/);
  });

  // The cursor is pinned before any SIPA is handed out, so a deposit is found however long the watcher takes to run
  // its first poll.
  it('finds a deposit made far below the tip of the first poll', async () => {
    let tip = 1000n;
    const scannedFrom: bigint[] = [];
    const funded = new Set<string>();
    const w = watcher(fakeClient({ tip: () => tip, funded, fundedAt: 1001n, onScan: f => scannedFrom.push(f) }));

    await w.initScanCursor();
    await seed(store, record(SIPA_A)); // the gateway hands SIPA_A out just above the seeded cursor
    funded.add(SIPA_A.toLowerCase());
    tip = 5000n; // the first poll only runs thousands of blocks later

    await w.pollOnce();

    expect(scannedFrom[0]).toBe(937n);
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BROADCASTED);
  });

  it('fails the poll and keeps the cursor when the tip is impossibly far behind it', async () => {
    await seed(store, record(SIPA_A));
    await seedCursor(store, 1000n);

    await expect(watcher(fakeClient({ tip: () => 10n })).pollOnce()).rejects.toThrow(/behind the scan cursor/);

    expect((await store.getLastScannedBlock())!.block).toBe(1000n);
  });

  it('skips scanning when no records are unfunded', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await seedCursor(store, 10n);
    let scans = 0;

    await watcher(fakeClient({ tip: () => 42n, onScan: () => scans++ })).pollOnce();
    expect(scans).toBe(0);
  });

  it('broadcasts funded-unbroadcast records and marks them broadcast with the tx hash', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await seedCursor(store, 10n);
    await watcher(fakeClient({ tip: () => 42n })).pollOnce();
    expect(broadcaster.broadcasted.map(r => r.sipa)).toEqual([SIPA_A]);
    const stored = (await store.getResolution(SIPA_A))!;
    expect(stored.sipaState).toBe(SIPAState.BROADCASTED);
    expect(stored.broadcastTxHash).toBe(TxHash.fromString('0xfeed').toString());
  });

  it('skips broadcasting unfunded and already-broadcast records', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.UNFUNDED }));
    await seed(store, record(SIPA_B, { sipaState: SIPAState.BROADCASTED }));
    await seedCursor(store, 9n);
    await watcher(fakeClient({ tip: () => 10n })).pollOnce();
    expect(broadcaster.broadcasted).toHaveLength(0);
  });

  it('does not re-broadcast on a second poll (dedup)', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await seedCursor(store, 10n);
    const w = watcher(fakeClient({ tip: () => 42n }));
    await w.pollOnce();
    await w.pollOnce();
    expect(broadcaster.broadcasted).toHaveLength(1);
  });

  it('retries broadcasting on the next poll after a failure', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await seedCursor(store, 10n);
    broadcaster.failNext = new Error('node down');
    const w = watcher(fakeClient({ tip: () => 42n }));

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
    await seedCursor(store, 10n);
    const dropped = (txHash: TxHash) =>
      Promise.resolve(txHash.equals(TxHash.fromString('0xdead')) ? TxStatus.DROPPED : TxStatus.PENDING);

    await watcher(fakeClient({ tip: () => 42n }), dropped).pollOnce();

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
    await seedCursor(store, 10n);

    await watcher(fakeClient({ tip: () => 42n }), () => Promise.resolve(TxStatus.FINALIZED)).pollOnce();

    expect(await store.getResolution(SIPA_A)).toBeUndefined();
    expect(broadcaster.broadcasted).toHaveLength(0);
  });

  it('prunes expired unfunded resolutions on the startup poll', async () => {
    await seed(store, record(SIPA_A, { day: 1 }));
    await seed(store, record(SIPA_B, { day: 100 }));
    await seedCursor(store, 10n);

    await watcher(fakeClient({ tip: () => 42n, day: 100 })).pollOnce();

    expect(await store.getResolution(SIPA_A)).toBeUndefined();
    expect(await store.getResolution(SIPA_B)).toBeDefined();
  });

  it('reconciles broadcast resolutions only every 10th poll', async () => {
    await seed(
      store,
      record(SIPA_A, { sipaState: SIPAState.BROADCASTED, broadcastTxHash: TxHash.fromString('0xdead').toString() }),
    );
    await seedCursor(store, 10n);
    let calls = 0;
    const counting = () => {
      calls++;
      return Promise.resolve(TxStatus.PENDING);
    };
    const w = watcher(fakeClient({ tip: () => 42n }), counting);

    for (let i = 0; i < 11; i++) {
      await w.pollOnce();
    }
    expect(calls).toBe(2); // polls 0 and 10
  });

  // A reorg replaces a block whose transfer we already acted on with one carrying a transfer to a different,
  // still-unfunded SIPA. The rewind + rescan must catch the replacement; the now-orphaned funding is a tolerated phantom.
  it('rewinds and rescans so a replacement block transfer to a still-unfunded SIPA is detected', async () => {
    await seed(store, record(SIPA_A));
    await seed(store, record(SIPA_B));
    await seedCursor(store, 98n);

    let reorged = false;
    const forkHeight = 100n;
    const hashAt = (n: bigint): Hex =>
      reorged && n >= forkHeight ? `0xff${n.toString(16).padStart(62, '0')}` : `0x${n.toString(16).padStart(64, '0')}`;

    const funded = new Set([SIPA_A.toLowerCase()]);
    let tip = 100n;
    const w = watcher(fakeClient({ tip: () => tip, funded, hashAt }));

    await w.pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BROADCASTED);
    expect((await store.getResolution(SIPA_B))!.sipaState).toBe(SIPAState.UNFUNDED);

    // Block 100 is reorged out; its replacement carries a transfer to B instead of A.
    reorged = true;
    funded.clear();
    funded.add(SIPA_B.toLowerCase());
    tip = 101n;
    await w.pollOnce();

    expect((await store.getResolution(SIPA_B))!.sipaState).toBe(SIPAState.BROADCASTED);
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BROADCASTED); // phantom, tolerated
  });

  // On any reorg the cursor rewinds a full REORG_DEPTH (the finalized boundary) and rescans, rather than walking to a
  // precise fork point. The rescanned range still covers the fork, so a replacement transfer there is caught.
  it('rewinds the cursor by REORG_DEPTH and rescans from the finalized boundary', async () => {
    await seed(store, record(SIPA_A));
    await seedCursor(store, 150n);

    let reorged = false;
    const forkHeight = 155n;
    const hashAt = (n: bigint): Hex =>
      reorged && n >= forkHeight ? `0xff${n.toString(16).padStart(62, '0')}` : `0x${n.toString(16).padStart(64, '0')}`;

    const funded = new Set<string>();
    let lastFrom: bigint | undefined;
    let tip = 160n;
    const w = watcher(fakeClient({ tip: () => tip, funded, onScan: f => (lastFrom = f), hashAt }));

    await w.pollOnce();

    // Block 160 is reorged out; its replacement carries a transfer to the still-unfunded SIPA_A.
    reorged = true;
    funded.add(SIPA_A.toLowerCase());
    tip = 161n;
    await w.pollOnce();

    expect(lastFrom).toBe(160n - 64n + 1n);
    expect((await store.getLastScannedBlock())!.block).toBe(161n);
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BROADCASTED);
  });

  it('bridges downtime by scanning the whole gap without a spurious rewind', async () => {
    await seed(store, record(SIPA_A));
    await seedCursor(store, 10n);

    let lastFrom: bigint | undefined;
    await watcher(fakeClient({ tip: () => 200n, onScan: f => (lastFrom = f) })).pollOnce();

    expect(lastFrom).toBe(11n);
    expect((await store.getLastScannedBlock())!.block).toBe(200n);
  });
});
