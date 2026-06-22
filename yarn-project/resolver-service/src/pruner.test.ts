import { createLogger } from '@aztec/foundation/log';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import { SECONDS_PER_DAY } from './day.js';
import { Pruner } from './pruner.js';
import { ResolverStore, SIPAState } from './resolver_store.js';
import { record, seed } from './test_helpers.js';

/** A PublicClient reporting `head` as the chain tip and its block timestamp at `day`. */
function fakeClient(day: number): PublicClient {
  return {
    getBlockNumber: () => Promise.resolve(50n),
    getBlock: () => Promise.resolve({ timestamp: BigInt(day) * SECONDS_PER_DAY }),
  } as unknown as PublicClient;
}

describe('Pruner', () => {
  let store: ResolverStore;

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
  });
  afterEach(async () => {
    await store.close();
  });

  it('prunes finalized-published and stale-unfunded records, keeping live ones', async () => {
    const live = '0x0000000000000000000000000000000000000001' as Address;
    const stale = '0x0000000000000000000000000000000000000002' as Address;
    const finalized = '0x0000000000000000000000000000000000000003' as Address;
    const unfinalized = '0x0000000000000000000000000000000000000004' as Address;
    await seed(store, record(live, { day: 100 }));
    await seed(store, record(stale, { day: 1 }));
    await seed(store, record(finalized, { sipaState: SIPAState.PUBLISHED, publishTxHash: '0xc' }));
    await seed(store, record(unfinalized, { sipaState: SIPAState.PUBLISHED, publishTxHash: '0xd' }));

    const pruner = new Pruner({
      store,
      publicClient: fakeClient(100),
      log: createLogger('test'),
      isFinalized: (txHash: Hex) => Promise.resolve(txHash === '0xc'),
    });

    await pruner.pruneOnce();
    expect((await store.getResolution(live))!.sipaState).toBe(SIPAState.UNFUNDED);
    expect(await store.getResolution(stale)).toBeUndefined();
    expect(await store.getResolution(finalized)).toBeUndefined();
    expect(await store.getResolution(unfinalized)).toBeDefined();
  });
});
