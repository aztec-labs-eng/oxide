import { createLogger } from '@aztec/foundation/log';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { ResolverConfig } from './config.js';
import { type ResolutionRecord, ResolverStore, SIPAState } from './resolver_store.js';
import { SIPAWatcher } from './sipa_watcher.js';

const TOKEN = '0x000000000000000000000000000000000000aaaa' as Address;

function record(sipa: Address, override: Partial<ResolutionRecord> = {}): ResolutionRecord {
  return {
    recipientHash: '0x',
    sharedSecret: '0x',
    recoveryAddress: '0x' as Address,
    recipientL2Address: '0x',
    rollupVersion: 1,
    depositPool: '0x' as Address,
    subsidyManager: '0x' as Address,
    sipa,
    day: 1,
    nonce: 0,
    sipaState: SIPAState.UNFUNDED,
    ...override,
  };
}

/** Seeds a record in its target state by driving the real lifecycle transitions from the UNFUNDED insert. */
async function seed(store: ResolverStore, rec: ResolutionRecord): Promise<void> {
  await store.putResolution(rec);
  if (rec.sipaState === SIPAState.UNFUNDED) {
    return;
  }
  await store.flipToFunded([rec.sipa]);
  if (rec.sipaState === SIPAState.FUNDED) {
    return;
  }
  await store.flipToPublished(rec.sipa, rec.publishTxHash ?? ('0x' as Hex));
}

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

describe('SIPAWatcher', () => {
  let store: ResolverStore;
  const config = { depositTokens: [TOKEN], pollIntervalMs: 1000, logScanWindow: 1000n } as ResolverConfig;

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
  });
  afterEach(async () => {
    await store.close();
  });

  it('flips a record to funded when a Transfer is observed and advances the last scanned block', async () => {
    const sipa = '0x0000000000000000000000000000000000000001' as Address;
    await seed(store, record(sipa));
    await store.setLastScannedBlock(10n);
    const funded = new Set<string>();
    let head = 42n;

    const watcher = new SIPAWatcher({
      config,
      store,
      publicClient: fakeClient({ head: () => head, funded }),
      log: createLogger('test'),
    });

    await watcher.pollOnce();
    expect((await store.getResolution(sipa))!.sipaState).toBe(SIPAState.UNFUNDED);
    expect(await store.getLastScannedBlock()).toBe(42n);

    funded.add(sipa.toLowerCase());
    head = 50n;
    await watcher.pollOnce();
    expect((await store.getResolution(sipa))!.sipaState).toBe(SIPAState.FUNDED);
  });

  it('skips scanning when no records are unfunded', async () => {
    const sipa = '0x0000000000000000000000000000000000000002' as Address;
    await seed(store, record(sipa, { sipaState: SIPAState.FUNDED }));
    await store.setLastScannedBlock(10n);
    let scans = 0;

    const watcher = new SIPAWatcher({
      config,
      store,
      publicClient: fakeClient({ head: () => 42n, onScan: () => scans++ }),
      log: createLogger('test'),
    });

    await watcher.pollOnce();
    expect(scans).toBe(0);
  });
});
