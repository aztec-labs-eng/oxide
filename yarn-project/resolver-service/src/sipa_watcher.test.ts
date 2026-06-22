import { createLogger } from '@aztec/foundation/log';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { ResolverConfig } from './config.js';
import type { ResolutionPublisher } from './resolution_publisher.js';
import { type ResolutionRecord, ResolverStore, SIPAState } from './resolver_store.js';
import { SIPAWatcher } from './sipa_watcher.js';
import { record, seed } from './test_helpers.js';

const TOKEN = '0x000000000000000000000000000000000000aaaa' as Address;

/** A PublicClient that reports `head()` as the chain tip and Transfers to any recipient in `funded`. */
function fakeClient(opts: { head: () => bigint; funded?: Set<string>; onScan?: () => void }): PublicClient {
  const funded = opts.funded ?? new Set<string>();
  return {
    getBlockNumber: () => Promise.resolve(opts.head()),
    getContractEvents: ({ args }: { args: { to: Address[] } }) => {
      opts.onScan?.();
      return Promise.resolve(args.to.filter(to => funded.has(to.toLowerCase())).map(to => ({ args: { to } })));
    },
  } as unknown as PublicClient;
}

/** Records publish calls instead of touching L2. `failNext` makes the next call reject, driving retry tests. */
class MockPublisher {
  readonly published: ResolutionRecord[] = [];
  failNext?: Error;

  publish(record: ResolutionRecord): Promise<Hex> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      return Promise.reject(err);
    }
    this.published.push(record);
    return Promise.resolve('0xfeed');
  }
}

const SIPA_A = '0x0000000000000000000000000000000000000001' as Address;
const SIPA_B = '0x0000000000000000000000000000000000000002' as Address;

describe('SIPAWatcher', () => {
  let store: ResolverStore;
  let publisher: MockPublisher;
  const config = { depositTokens: [TOKEN], pollIntervalMs: 1000, logScanWindow: 1000n } as ResolverConfig;

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
    publisher = new MockPublisher();
  });
  afterEach(async () => {
    await store.close();
  });

  // The watcher only ever calls `publish`; cast the mock past the concrete publisher's private fields.
  const watcher = (publicClient: PublicClient) =>
    new SIPAWatcher({
      config,
      store,
      publicClient,
      publisher: publisher as unknown as ResolutionPublisher,
      log: createLogger('test'),
    });

  it('flips an observed transfer to funded, publishes it, and advances the last scanned block', async () => {
    await seed(store, record(SIPA_A));
    await store.setLastScannedBlock(10n);
    const funded = new Set<string>();
    let head = 42n;
    const w = watcher(fakeClient({ head: () => head, funded }));

    await w.pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.UNFUNDED);
    expect(await store.getLastScannedBlock()).toBe(42n);

    funded.add(SIPA_A.toLowerCase());
    head = 50n;
    await w.pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.PUBLISHED);
    expect(publisher.published.map(r => r.sipa)).toEqual([SIPA_A]);
    expect(await store.getLastScannedBlock()).toBe(50n);
  });

  it('skips scanning when no records are unfunded', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await store.setLastScannedBlock(10n);
    let scans = 0;

    await watcher(fakeClient({ head: () => 42n, onScan: () => scans++ })).pollOnce();
    expect(scans).toBe(0);
  });

  it('publishes funded-unpublished records and marks them published with the tx hash', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await watcher(fakeClient({ head: () => 42n })).pollOnce();
    expect(publisher.published.map(r => r.sipa)).toEqual([SIPA_A]);
    const stored = (await store.getResolution(SIPA_A))!;
    expect(stored.sipaState).toBe(SIPAState.PUBLISHED);
    expect(stored.publishTxHash).toBe('0xfeed');
  });

  it('skips publishing unfunded and already-published records', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.UNFUNDED }));
    await seed(store, record(SIPA_B, { sipaState: SIPAState.PUBLISHED }));
    await watcher(fakeClient({ head: () => 10n })).pollOnce();
    expect(publisher.published).toHaveLength(0);
  });

  it('does not re-publish on a second poll (dedup)', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    const w = watcher(fakeClient({ head: () => 42n }));
    await w.pollOnce();
    await w.pollOnce();
    expect(publisher.published).toHaveLength(1);
  });

  it('retries publishing on the next poll after a failure', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    publisher.failNext = new Error('node down');
    const w = watcher(fakeClient({ head: () => 42n }));

    await w.pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.FUNDED);

    await w.pollOnce();
    expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.PUBLISHED);
    expect(publisher.published).toHaveLength(1);
  });
});
