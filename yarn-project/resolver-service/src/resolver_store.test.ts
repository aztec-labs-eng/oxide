import { MAX_NONCE } from '@oxide/resolver-lib/resolution.js';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { Address, Hex } from 'viem';

import { type ResolutionRecord, ResolverStore, SIPAState } from './resolver_store.js';

const USER = '0x00000000000000000000000000000000000000000000000000000000000a11ce' as Hex;

function record(sipa: Address, over: Partial<ResolutionRecord> = {}): ResolutionRecord {
  return {
    recipientHash: '0x',
    sharedSecret: '0x',
    recoveryAddress: '0x' as Address,
    recipientL2Address: '0x',
    rollupVersion: 1,
    depositPool: '0x' as Address,
    subsidyManager: '0x' as Address,
    sipa,
    day: 100,
    nonce: 0,
    sipaState: SIPAState.UNFUNDED,
    ...over,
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

const SIPA_A = '0x0000000000000000000000000000000000000001' as Address;
const SIPA_B = '0x0000000000000000000000000000000000000002' as Address;

describe('ResolverStore nonces', () => {
  let store: ResolverStore;

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
  });
  afterEach(async () => {
    await store.close();
  });

  it('hands out sequential nonces starting at 0', async () => {
    expect(await store.nextNonce(USER, 100)).toBe(0);
    expect(await store.nextNonce(USER, 100)).toBe(1);
    expect(await store.nextNonce(USER, 100)).toBe(2);
  });

  it('nonces are namespaced per (user, day)', async () => {
    expect(await store.nextNonce(USER, 100)).toBe(0);
    expect(await store.nextNonce(USER, 101)).toBe(0);
    expect(await store.nextNonce(USER, 100)).toBe(1);
  });

  // Without per-key serialization, concurrent read-modify-writes would reuse a nonce. Firing 50 at once must still
  // yield a gapless 0..49, proving each call saw the prior write.
  it('concurrent allocations never collide', async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () => store.nextNonce(USER, 7)));
    expect(new Set(results).size).toBe(50);
    expect([...results].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i));
  });

  it('throws once the nonce space is exhausted', async () => {
    await store.nonces.set(`${USER}:9`, MAX_NONCE);
    await expect(store.nextNonce(USER, 9)).rejects.toThrow('nonce space exhausted');
  });

});

describe('ResolverStore prune', () => {
  let store: ResolverStore;

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
  });
  afterEach(async () => {
    await store.close();
  });

  it('drops nonce counters older than the one-day retention window', async () => {
    for (const day of [10, 11, 12]) {
      await store.nextNonce(USER, day);
    }
    expect(await store.pruneNonces(12)).toBe(1);
    expect(await store.nonces.getAsync(`${USER}:10`)).toBeUndefined();
    expect(await store.nonces.getAsync(`${USER}:11`)).toBe(1);
    expect(await store.nonces.getAsync(`${USER}:12`)).toBe(1);
  });

  it('reports published txs awaiting finality', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.PUBLISHED, publishTxHash: '0xaaaa' }));
    await seed(store, record(SIPA_B, { sipaState: SIPAState.PUBLISHED, publishTxHash: '0xbbbb' }));
    expect(new Set(await store.getNotFinalizedTxs())).toEqual(new Set(['0xaaaa', '0xbbbb']));
  });

  it('drops a published resolution once its tx is finalized, keeping unfinalized ones', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.PUBLISHED, publishTxHash: '0xaaaa' }));
    await seed(store, record(SIPA_B, { sipaState: SIPAState.PUBLISHED, publishTxHash: '0xbbbb' }));

    expect(await store.pruneFinalized(['0xaaaa'])).toBe(1);
    expect(await store.getResolution(SIPA_A)).toBeUndefined();
    expect(await store.getResolution(SIPA_B)).toBeDefined();
  });

  it('drops stale unfunded resolutions but keeps recent ones and mid-flight funded ones', async () => {
    await seed(store, record(SIPA_A, { day: 90 }));
    await seed(store, record(SIPA_B, { day: 100 }));
    // Funded-but-unpublished is mid-flight: kept regardless of age.
    const stuck = '0x0000000000000000000000000000000000000003' as Address;
    await seed(store, record(stuck, { day: 90, sipaState: SIPAState.FUNDED }));

    expect(await store.pruneExpired(100)).toBe(1);
    expect(await store.getResolution(SIPA_A)).toBeUndefined();
    expect(await store.getResolution(SIPA_B)).toBeDefined();
    expect(await store.getResolution(stuck)).toBeDefined();
  });

  it('prunes nothing when empty', async () => {
    expect(await store.pruneNonces(100)).toBe(0);
    expect(await store.pruneFinalized([])).toBe(0);
    expect(await store.pruneExpired(100)).toBe(0);
  });
});
