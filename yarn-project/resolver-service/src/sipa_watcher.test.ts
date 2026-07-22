import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { TxHash, TxStatus } from '@aztec/stdlib/tx';

import { SqliteTransferEventStore, type TransferEventStore } from '@oxide/watcher-lib/event-store';
import type { TransferIngester } from '@oxide/watcher-lib/ingester';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Hex, PublicClient } from 'viem';

import type { ResolverConfig } from './config.js';
import { SECONDS_PER_DAY } from './day.js';
import { type ResolutionRecord, ResolverStore, SIPAState } from './resolver_store.js';
import type { SipaBroadcaster } from './sipa_broadcaster.js';
import { SIPAWatcher } from './sipa_watcher.js';
import { record, seed } from './test_helpers.js';

const TOKEN = EthAddress.fromString('0x000000000000000000000000000000000000aaaa');

/** A client that only reports the chain tip; the watcher's L1 log scanning lives in the mocked transfer ingester. */
function fakeClient(opts: { tip: () => bigint; day?: number }): PublicClient {
  return {
    getBlock: () =>
      Promise.resolve({
        number: opts.tip(),
        hash: `0x${opts.tip().toString(16).padStart(64, '0')}` as Hex,
        timestamp: BigInt(opts.day ?? 0) * SECONDS_PER_DAY,
      }),
  } as unknown as PublicClient;
}

/** Records `findRecipients`/prune calls; `funded` controls which candidates `findRecipients` reports as matched. */
function fakeTransferStore(funded: Set<string> = new Set()) {
  const findRecipientsCalls: EthAddress[][] = [];
  const pruneCalls: Date[] = [];
  const store = {
    findRecipients: jest.fn((_tokens: EthAddress[], candidates: EthAddress[]) => {
      findRecipientsCalls.push(candidates);
      return Promise.resolve(candidates.filter(c => funded.has(c.toString())));
    }),
    pruneObservedBefore: jest.fn((cutoff: Date) => {
      pruneCalls.push(cutoff);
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
  const watcher = (opts: {
    publicClient: PublicClient;
    transferStore: TransferEventStore;
    transferIngester: TransferIngester;
    txStatus?: (txHash: TxHash) => Promise<TxStatus>;
  }) =>
    new SIPAWatcher({
      config,
      store,
      publicClient: opts.publicClient,
      broadcaster: broadcaster as unknown as SipaBroadcaster,
      transferStore: opts.transferStore,
      transferIngester: opts.transferIngester,
      getTxStatus: opts.txStatus ?? pending,
      log: createLogger('test'),
    });

  it('ingests up to the chain tip, flips a matched transfer to funded, and broadcasts it', async () => {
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
