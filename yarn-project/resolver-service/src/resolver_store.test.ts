import { EthAddress } from '@aztec/foundation/eth-address';
import type { AztecAsyncMap } from '@aztec/kv-store';
import { TxHash } from '@aztec/stdlib/tx';

import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import pg from 'pg';
import type { Hex } from 'viem';

import { LmdbResolverStore } from './lmdb_resolver_store.js';
import { PgResolverStore } from './pg_resolver_store.js';
import { CACHED_PROOF_CLAIM_TIMEOUT_MS, type CachedProofKey, type ResolverStore, SIPAState } from './resolver_store.js';
import { record, seed } from './test_helpers.js';

const USER = '0x00000000000000000000000000000000000000000000000000000000000a11ce' as Hex;

const SIPA_A = EthAddress.fromString('0x0000000000000000000000000000000000000001');
const SIPA_B = EthAddress.fromString('0x0000000000000000000000000000000000000002');

type ContractHooks = {
  openStore: () => Promise<ResolverStore>;
  /** Backdoor into the nonce counter so exhaustion is seedable without MAX_NONCE allocations. */
  setNonceCount: (store: ResolverStore, user: Hex, day: number, n: number) => Promise<void>;
  /** Ages a pending cache claim past the reclaim timeout, so reclaim is testable without waiting. */
  expireClaim: (store: ResolverStore, key: CachedProofKey) => Promise<void>;
};

/** Behavior every ResolverStore backend must satisfy; each backend instantiates it below. */
function describeResolverStoreContract(name: string, { openStore, setNonceCount, expireClaim }: ContractHooks): void {
  describe(`${name} nonces`, () => {
    let store: ResolverStore;

    beforeEach(async () => {
      store = await openStore();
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
      await setNonceCount(store, USER, 9, MAX_NONCE);
      await expect(store.nextNonce(USER, 9)).rejects.toThrow('nonce space exhausted');
    });
  });

  describe(`${name} prune`, () => {
    let store: ResolverStore;

    beforeEach(async () => {
      store = await openStore();
    });
    afterEach(async () => {
      await store.close();
    });

    it('drops nonce counters older than the one-day retention window', async () => {
      for (const day of [10, 11, 12]) {
        await store.nextNonce(USER, day);
      }
      expect(await store.pruneNonces(12)).toBe(1);
      // The pruned day's counter restarts at 0; the kept days continue where they left off.
      expect(await store.nextNonce(USER, 10)).toBe(0);
      expect(await store.nextNonce(USER, 11)).toBe(1);
      expect(await store.nextNonce(USER, 12)).toBe(1);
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

    it('retains a blocked funded resolution in its terminal state', async () => {
      await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));

      await store.blockResolution(SIPA_A);

      expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BLOCKED);
    });

    it('rejects blocking a non-funded or unknown resolution', async () => {
      await seed(store, record(SIPA_A, { sipaState: SIPAState.UNFUNDED }));
      await expect(store.blockResolution(SIPA_A)).rejects.toThrow(/not in FUNDED state/);
      await expect(store.blockResolution(SIPA_B)).rejects.toThrow(/not in FUNDED state/);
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

  describe(`${name} lifecycle`, () => {
    let store: ResolverStore;

    beforeEach(async () => {
      store = await openStore();
    });
    afterEach(async () => {
      await store.close();
    });

    it('round-trips a resolution record through the state flips', async () => {
      const rec = record(SIPA_A, { day: 42, nonce: 7, rollupVersion: 3n });
      await store.putResolution(rec);
      expect(await store.getResolution(SIPA_A)).toEqual(rec);
      expect((await store.getUnfundedSIPAs()).map(s => s.toString())).toEqual([SIPA_A.toString()]);

      await store.flipToFunded([SIPA_A, SIPA_B]); // unknown SIPA_B is skipped
      expect(await store.getUnfundedSIPAs()).toEqual([]);
      expect((await store.getFundedResolutions()).map(r => r.sipa.toString())).toEqual([SIPA_A.toString()]);
    });

    it('flipToBroadcasted records the tx hash and flipToFunded skips non-unfunded records', async () => {
      const txHash = TxHash.fromString('0xbeef').toString();
      await seed(store, record(SIPA_A, { sipaState: SIPAState.BROADCASTED, broadcastTxHash: txHash }));
      const stored = (await store.getResolution(SIPA_A))!;
      expect(stored.sipaState).toBe(SIPAState.BROADCASTED);
      expect(stored.broadcastTxHash).toBe(txHash);
      expect((await store.getBroadcastedResolutions()).map(r => r.sipa.toString())).toEqual([SIPA_A.toString()]);

      await store.flipToFunded([SIPA_A]); // already past UNFUNDED: skipped
      expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BROADCASTED);
    });
  });

  describe(`${name} scan cursor`, () => {
    let store: ResolverStore;

    beforeEach(async () => {
      store = await openStore();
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

    it('round-trips the watcher heartbeat, undefined before the first successful poll', async () => {
      expect(await store.getWatcherHeartbeat()).toBeUndefined();
      const heartbeat = new Date('2026-08-22T12:34:56.789Z');
      await store.setWatcherHeartbeat(heartbeat);
      expect(await store.getWatcherHeartbeat()).toEqual(heartbeat);
    });
  });

  describe(`${name} proof cache`, () => {
    let store: ResolverStore;
    const CONTEXT = '0x00000000000000000000000000000000000000000000000000000000000c0ffe' as Hex;
    const OTHER_CONTEXT = '0x00000000000000000000000000000000000000000000000000000000000dec0d' as Hex;
    const key: CachedProofKey = { userAddress: USER, day: 100, contextHash: CONTEXT, slot: 0 };
    const RESPONSE = '0xdeadbeef' as Hex;

    beforeEach(async () => {
      store = await openStore();
    });
    afterEach(async () => {
      await store.close();
    });

    it('claims a slot once, so a duplicate job never proves twice', async () => {
      expect(await store.claimCachedProofSlot(key)).toBe(true);
      expect(await store.claimCachedProofSlot(key)).toBe(false);
      expect((await store.getCachedProof(key))!.state).toBe('pending');
    });

    it('reclaims a slot a prover claimed and never filled', async () => {
      expect(await store.claimCachedProofSlot(key)).toBe(true);
      await expireClaim(store, key);
      expect(await store.claimCachedProofSlot(key)).toBe(true);
    });

    it('refuses to fill a slot another prover reclaimed, so the late proof is dropped', async () => {
      expect(await store.claimCachedProofSlot(key)).toBe(true);
      await expireClaim(store, key);
      expect(await store.claimCachedProofSlot(key)).toBe(true); // a second prover now owns the slot
      await store.fillCachedProof(key, 1, record(SIPA_B, { day: key.day, nonce: 1 }), RESPONSE);

      // The first prover finishes last: its fill must not overwrite the live claim.
      expect(await store.fillCachedProof(key, 3, record(SIPA_A, { day: key.day, nonce: 3 }), '0xbeef' as Hex)).toBe(
        false,
      );
      expect((await store.getCachedProof(key))!.nonce).toBe(1);
    });

    it('never reclaims a filled slot', async () => {
      await store.claimCachedProofSlot(key);
      await store.fillCachedProof(key, 3, record(SIPA_A, { day: key.day, nonce: 3 }), RESPONSE);
      await expireClaim(store, key);
      expect(await store.claimCachedProofSlot(key)).toBe(false);
    });

    it('fills a claimed slot and reads it back', async () => {
      await store.claimCachedProofSlot(key);
      expect(await store.fillCachedProof(key, 3, record(SIPA_A, { day: key.day, nonce: 3 }), RESPONSE)).toBe(true);
      const cached = (await store.getCachedProof(key))!;
      expect(cached.state).toBe('ready');
      expect(cached.nonce).toBe(3);
      expect(cached.response).toBe(RESPONSE);
      expect(cached.record!.sipa.toString()).toBe(SIPA_A.toString());
    });

    it('pops a ready row once, activating it as a watched resolution', async () => {
      await store.claimCachedProofSlot(key);
      await store.fillCachedProof(key, 3, record(SIPA_A, { day: key.day, nonce: 3 }), RESPONSE);

      // Before the pop the SIPA is dormant: it must not be in the deposit scan.
      expect(await store.getUnfundedSIPAs()).toEqual([]);

      expect(await store.popCachedProof(USER, key.day, CONTEXT)).toBe(RESPONSE);
      expect((await store.getUnfundedSIPAs()).map(s => s.toString())).toEqual([SIPA_A.toString()]);
      expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.UNFUNDED);
      // The row is gone, so a second resolve cannot be served the same SIPA.
      expect(await store.popCachedProof(USER, key.day, CONTEXT)).toBeUndefined();
      expect(await store.getCachedProof(key)).toBeUndefined();
    });

    it('does not pop a pending row, another day, or another registry context', async () => {
      await store.claimCachedProofSlot(key);
      expect(await store.popCachedProof(USER, key.day, CONTEXT)).toBeUndefined();

      await store.fillCachedProof(key, 3, record(SIPA_A, { day: key.day, nonce: 3 }), RESPONSE);
      expect(await store.popCachedProof(USER, key.day + 1, CONTEXT)).toBeUndefined();
      expect(await store.popCachedProof(USER, key.day, OTHER_CONTEXT)).toBeUndefined();
      expect(await store.popCachedProof(USER, key.day, CONTEXT)).toBe(RESPONSE);
    });

    it('pages known users in address order and keeps the block they were first seen at', async () => {
      await store.upsertKnownUsers([
        { userAddress: '0xaa' as Hex, seenBlock: 10n },
        { userAddress: '0xbb' as Hex, seenBlock: 11n },
      ]);
      await store.upsertKnownUsers([{ userAddress: '0xcc' as Hex, seenBlock: 12n }]);

      expect(await store.pageKnownUsers(undefined, 2)).toEqual(['0xaa', '0xbb']);
      expect(await store.pageKnownUsers('0xbb' as Hex, 2)).toEqual(['0xcc']);
      expect(await store.pageKnownUsers('0xcc' as Hex, 2)).toEqual([]);
    });

    it('counts known users with no ready row for the day', async () => {
      await store.upsertKnownUsers([
        { userAddress: USER, seenBlock: 1n },
        { userAddress: '0xbb' as Hex, seenBlock: 2n },
      ]);
      expect(await store.countUsersWithoutCachedProof(key.day)).toBe(2);

      await store.claimCachedProofSlot(key);
      expect(await store.countUsersWithoutCachedProof(key.day)).toBe(2); // pending is not servable
      await store.fillCachedProof(key, 3, record(SIPA_A, { day: key.day, nonce: 3 }), RESPONSE);
      expect(await store.countUsersWithoutCachedProof(key.day)).toBe(1);
      expect(await store.countUsersWithoutCachedProof(key.day + 1)).toBe(2);
    });

    it('round-trips the registry cursor and the sweep cursor', async () => {
      expect(await store.getRegistryCursor()).toBeUndefined();
      await store.setRegistryCursor(500n, '0xabc' as Hex);
      expect(await store.getRegistryCursor()).toEqual({ block: 500n, hash: '0xabc' });
      await store.setRegistryCursor(400n, '0xdef' as Hex); // a reorg rewinds it
      expect(await store.getRegistryCursor()).toEqual({ block: 400n, hash: '0xdef' });

      expect(await store.getSweepCursor()).toBeUndefined();
      await store.setSweepCursor(7, '0xaa' as Hex);
      expect(await store.getSweepCursor()).toEqual({ day: 7, afterUser: '0xaa' });
      await store.setSweepCursor(8, undefined); // the day rolled: the sweep restarts
      expect(await store.getSweepCursor()).toEqual({ day: 8 });
    });

    it('prunes cache rows outside the retention window without counting them as expired resolutions', async () => {
      const stale: CachedProofKey = { ...key, day: 90 };
      await store.claimCachedProofSlot(stale);
      await store.fillCachedProof(stale, 0, record(SIPA_B, { day: 90 }), RESPONSE);
      await store.claimCachedProofSlot(key);
      await store.fillCachedProof(key, 0, record(SIPA_A, { day: key.day }), RESPONSE);

      // Zero: a dormant row was never a watched SIPA, so it must not inflate the never-funded count.
      expect(await store.pruneExpired(key.day)).toBe(0);
      expect(await store.getCachedProof(stale)).toBeUndefined();
      expect(await store.getCachedProof(key)).toBeDefined();
    });
  });

  describe(`${name} deposit tokens`, () => {
    let store: ResolverStore;
    const TOKEN_A = EthAddress.fromString('0x000000000000000000000000000000000000aaaa');
    const TOKEN_B = EthAddress.fromString('0x000000000000000000000000000000000000bbbb');

    beforeEach(async () => {
      store = await openStore();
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
}

describeResolverStoreContract('LmdbResolverStore', {
  openStore: () => LmdbResolverStore.openEphemeral(),
  setNonceCount: async (store, user, day, n) => {
    const counters = (store as unknown as { nonces: AztecAsyncMap<string, number> }).nonces;
    await counters.set(`${user}:${day}`, n);
  },
  expireClaim: async (store, key) => {
    const rows = (store as unknown as { cachedProofs: AztecAsyncMap<string, { claimedAt: number }> }).cachedProofs;
    const mapKey = `${key.userAddress}:${key.day}:${key.contextHash}:${key.slot}`;
    const stored = (await rows.getAsync(mapKey))!;
    await rows.set(mapKey, { ...stored, claimedAt: stored.claimedAt - CACHED_PROOF_CLAIM_TIMEOUT_MS - 1_000 });
  },
});

// Needs a live Postgres (docker run -p 5432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine and
// OXIDE_TEST_PG_URL=postgres://postgres@localhost:5432/postgres). Skipped when unset.
const PG_URL = process.env.OXIDE_TEST_PG_URL;
(PG_URL ? describe : describe.skip)('PgResolverStore backend', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 2 });
  });
  afterAll(async () => {
    await pool.end();
  });

  describeResolverStoreContract('PgResolverStore', {
    openStore: async () => {
      const store = await PgResolverStore.open(PG_URL!, { poolMax: 5 });
      await pool.query(
        'TRUNCATE nonces, resolutions, last_scanned_block, deposit_tokens, watcher_heartbeat, cached_proofs, known_users, registry_cursor, sweep_cursor',
      );
      return store;
    },
    setNonceCount: async (_store, user, day, n) => {
      await pool.query(
        'INSERT INTO nonces (user_address, day, n) VALUES ($1, $2, $3) ON CONFLICT (user_address, day) DO UPDATE SET n = $3',
        [user, day, n],
      );
    },
    expireClaim: async (_store, key) => {
      await pool.query(
        `UPDATE cached_proofs SET claimed_at = now() - ($5::double precision * interval '1 second')
         WHERE user_address = $1 AND day = $2 AND context_hash = $3 AND slot = $4`,
        [key.userAddress, key.day, key.contextHash, key.slot, CACHED_PROOF_CLAIM_TIMEOUT_MS / 1000 + 60],
      );
    },
  });
});
