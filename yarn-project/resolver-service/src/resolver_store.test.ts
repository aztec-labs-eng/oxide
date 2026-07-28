import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAsyncMap } from '@aztec/kv-store';

import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { Hex } from 'viem';

import { ResolverStore, SIPAState } from './resolver_store.js';
import { record, seed } from './test_helpers.js';

const USER = '0x00000000000000000000000000000000000000000000000000000000000a11ce' as Hex;

const SIPA_A = EthAddress.fromString('0x0000000000000000000000000000000000000001');
const SIPA_B = EthAddress.fromString('0x0000000000000000000000000000000000000002');

/**
 * A handle that llows direct access to the store's private nonce counters. Used for seeding exhaustion and asserting
 * prune results.
 */
function nonceCounters(store: ResolverStore): AztecAsyncMap<string, number> {
  return (store as unknown as { nonces: AztecAsyncMap<string, number> }).nonces;
}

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
    await nonceCounters(store).set(`${USER}:9`, MAX_NONCE);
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
    expect(await nonceCounters(store).getAsync(`${USER}:10`)).toBeUndefined();
    expect(await nonceCounters(store).getAsync(`${USER}:11`)).toBe(1);
    expect(await nonceCounters(store).getAsync(`${USER}:12`)).toBe(1);
  });

  it('reverts a dropped broadcast to funded and clears its broadcast tx hash', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.BROADCASTED, broadcastTxHash: '0xaaaa' }));

    await store.revertToFunded(SIPA_A);
    const stored = (await store.getResolution(SIPA_A))!;
    expect(stored.sipaState).toBe(SIPAState.FUNDED);
    expect(stored.broadcastTxHash).toBeUndefined();
    expect('broadcastTxHash' in stored).toBe(false);
  });

  it('revertToFunded throws on non-broadcast or unknown records', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await expect(store.revertToFunded(SIPA_A)).rejects.toThrow(/not in BROADCASTED state/);

    await seed(store, record(SIPA_B, { sipaState: SIPAState.UNFUNDED }));
    await expect(store.revertToFunded(SIPA_B)).rejects.toThrow(/not in BROADCASTED state/);

    const unknown = EthAddress.fromString('0x0000000000000000000000000000000000000009');
    await expect(store.revertToFunded(unknown)).rejects.toThrow(/not in BROADCASTED state/);
  });

  it('pruneFinalized removes a broadcast record', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.BROADCASTED, broadcastTxHash: '0xaaaa' }));
    await store.pruneFinalized(SIPA_A);
    expect(await store.getResolution(SIPA_A)).toBeUndefined();
  });

  it('pruneFinalized throws on non-broadcast or unknown records', async () => {
    await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await expect(store.pruneFinalized(SIPA_A)).rejects.toThrow(/not in BROADCASTED state/);

    const unknown = EthAddress.fromString('0x0000000000000000000000000000000000000009');
    await expect(store.pruneFinalized(unknown)).rejects.toThrow(/not in BROADCASTED state/);
  });

  it('drops stale unfunded resolutions but keeps recent ones and mid-flight funded ones', async () => {
    await seed(store, record(SIPA_A, { day: 90 }));
    await seed(store, record(SIPA_B, { day: 100 }));
    // Funded-but-unbroadcast is mid-flight: kept regardless of age.
    const stuck = EthAddress.fromString('0x0000000000000000000000000000000000000003');
    await seed(store, record(stuck, { day: 90, sipaState: SIPAState.FUNDED }));

    expect(await store.pruneExpired(100)).toBe(1);
    expect(await store.getResolution(SIPA_A)).toBeUndefined();
    expect(await store.getResolution(SIPA_B)).toBeDefined();
    expect(await store.getResolution(stuck)).toBeDefined();
  });

  it('prunes nothing when empty', async () => {
    expect(await store.pruneNonces(100)).toBe(0);
    expect(await store.pruneExpired(100)).toBe(0);
  });
});

describe('ResolverStore scan cursor', () => {
  let store: ResolverStore;

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
  });
  afterEach(async () => {
    await store.close();
  });

  it('round-trips the cursor and its hash, undefined before the first poll', async () => {
    expect(await store.getLastScannedBlock()).toBeUndefined();
    await store.setLastScannedBlock(100n, '0xabc' as Hex);
    expect(await store.getLastScannedBlock()).toEqual({ block: 100n, hash: '0xabc' });
  });

  it('allows the scan cursor to move backwards (reorg rewind)', async () => {
    await store.setLastScannedBlock(100n, '0x64' as Hex);
    await store.setLastScannedBlock(90n, '0x5a' as Hex);
    expect((await store.getLastScannedBlock())!.block).toBe(90n);
  });
});

describe('ResolverStore deposit tokens', () => {
  let store: ResolverStore;
  const TOKEN_A = EthAddress.fromString('0x000000000000000000000000000000000000aaaa');
  const TOKEN_B = EthAddress.fromString('0x000000000000000000000000000000000000bbbb');

  beforeEach(async () => {
    store = await ResolverStore.openEphemeral();
  });
  afterEach(async () => {
    await store.close();
  });

  it('pins the set on first use and accepts it again', async () => {
    await store.assertDepositTokensUnchanged([TOKEN_A, TOKEN_B]);
    await expect(store.assertDepositTokensUnchanged([TOKEN_A, TOKEN_B])).resolves.toBeUndefined();
  });

  it('ignores ordering', async () => {
    await store.assertDepositTokensUnchanged([TOKEN_A, TOKEN_B]);
    await expect(store.assertDepositTokensUnchanged([TOKEN_B, TOKEN_A])).resolves.toBeUndefined();
  });

  it('rejects an added token', async () => {
    await store.assertDepositTokensUnchanged([TOKEN_A]);
    await expect(store.assertDepositTokensUnchanged([TOKEN_A, TOKEN_B])).rejects.toThrow(/deposit tokens changed/);
  });

  it('rejects a removed token', async () => {
    await store.assertDepositTokensUnchanged([TOKEN_A, TOKEN_B]);
    await expect(store.assertDepositTokensUnchanged([TOKEN_A])).rejects.toThrow(/deposit tokens changed/);
  });
});
