import { createLogger } from '@aztec/foundation/log';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { Address } from 'viem';

import type { ResolverConfig } from './config.js';
import { type ResolutionRecord, ResolverStore } from './resolver_store.js';
import { SipaWatcher } from './sipa_watcher.js';

const TOKEN = '0x000000000000000000000000000000000000aaaa' as Address;

function record(sipa: Address): ResolutionRecord {
  return {
    recipientHash: '0x',
    sharedSecret: '0x',
    recoveryAddress: '0x' as Address,
    recipientL2Address: '0x',
    rollupVersion: 1,
    depositPool: '0x' as Address,
    subsidyManager: '0x' as Address,
    sipaAddress: sipa,
    day: 1,
    nonce: 0,
    funded: false,
    published: false,
  };
}

describe('SipaWatcher', () => {
  let store: ResolverStore;
  const config = { depositTokens: [TOKEN], pollIntervalMs: 1000 } as ResolverConfig;

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
  });
  afterEach(async () => {
    await store.close();
  });

  it('flips a record to funded when a balance appears and advances the cursor', async () => {
    const sipa = '0x0000000000000000000000000000000000000001' as Address;
    await store.putResolution(record(sipa));
    const balances = new Map<string, bigint>();

    const watcher = new SipaWatcher({
      config,
      store,
      readBalance: (_token, account) => Promise.resolve(balances.get(account.toLowerCase()) ?? 0n),
      log: createLogger('test'),
      latestBlock: () => Promise.resolve(42n),
    });

    await watcher.pollOnce();
    expect((await store.getResolution(sipa))!.funded).toBe(false);
    expect(await store.getWatchCursor()).toBe(42n);

    balances.set(sipa.toLowerCase(), 5n);
    await watcher.pollOnce();
    expect((await store.getResolution(sipa))!.funded).toBe(true);
  });

  it('skips records already marked funded', async () => {
    const sipa = '0x0000000000000000000000000000000000000002' as Address;
    await store.putResolution({ ...record(sipa), funded: true });
    let reads = 0;

    const watcher = new SipaWatcher({
      config,
      store,
      readBalance: () => {
        reads++;
        return Promise.resolve(0n);
      },
      log: createLogger('test'),
      latestBlock: () => Promise.resolve(1n),
    });

    await watcher.pollOnce();
    expect(reads).toBe(0);
  });
});
