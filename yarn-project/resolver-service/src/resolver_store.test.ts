import { EthAddress } from '@aztec/foundation/eth-address';
import type { AztecAsyncMap } from '@aztec/kv-store';
import { TxHash } from '@aztec/stdlib/tx';

import { MAINNET_DEPOSIT_TOKENS } from '@oxide/l1-contracts';
import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';
import type { BlockRef } from '@oxide/watcher-lib/cursor';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import pg from 'pg';
import type { Hex } from 'viem';

import { LmdbResolverStore } from './lmdb_resolver_store.js';
import { PgResolverStore } from './pg_resolver_store.js';
import { type ResolverStore, SIPAState } from './resolver_store.js';
import { record, seed } from './test_helpers.js';

const USER = '0x00000000000000000000000000000000000000000000000000000000000a11ce' as Hex;

const SIPA_A = EthAddress.fromString('0x0000000000000000000000000000000000000001');
const SIPA_B = EthAddress.fromString('0x0000000000000000000000000000000000000002');
const SIPA_C = EthAddress.fromString('0x0000000000000000000000000000000000000003');

type ContractHooks = {
  openStore: () => Promise<ResolverStore>;
  /** Backdoor into the nonce counter so exhaustion is seedable without MAX_NONCE allocations. */
  setNonceCount: (store: ResolverStore, user: Hex, day: number, n: number) => Promise<void>;
};

/** Behavior every ResolverStore backend must satisfy; each backend instantiates it below. */
function describeResolverStoreContract(name: string, { openStore, setNonceCount }: ContractHooks): void {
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

  describe(`${name} deposit tokens`, () => {
    let store: ResolverStore;
    const TOKEN_A = EthAddress.fromString('0x000000000000000000000000000000000000aaaa');
    const TOKEN_B = EthAddress.fromString('0x000000000000000000000000000000000000bbbb');
    const TOKEN_C = EthAddress.fromString('0x000000000000000000000000000000000000cccc');
    const CURSOR = { block: 1000n, hash: '0x03e8' as Hex };
    const TARGET = { block: 400n, hash: '0x0190' as Hex };

    /** A rescan-start callback that records the days it gets and returns `target`. */
    const rescanFrom = (target: BlockRef = TARGET) => {
      const days: number[] = [];
      const fn = (day: number) => {
        days.push(day);
        return Promise.resolve(target);
      };
      return { fn, days };
    };

    beforeEach(async () => {
      store = await openStore();
    });
    afterEach(async () => {
      await store.close();
    });

    it('pins the set on first use and then accepts an equal set with no change', async () => {
      await store.setLastScannedBlock(CURSOR.block, CURSOR.hash);
      const rescan = rescanFrom();
      await store.pinDepositTokens([TOKEN_A, TOKEN_B], rescan.fn);
      await store.pinDepositTokens([TOKEN_A, TOKEN_B], rescan.fn);

      expect(rescan.days).toEqual([]);
      expect(await store.getLastScannedBlock()).toEqual(CURSOR);
    });

    it('ignores ordering', async () => {
      await store.pinDepositTokens([TOKEN_A, TOKEN_B], rescanFrom().fn);
      await expect(store.pinDepositTokens([TOKEN_B, TOKEN_A], rescanFrom().fn)).resolves.toBeUndefined();
    });

    it('accepts an added token, pins the new set, and moves the cursor back to the rescan start', async () => {
      await store.setLastScannedBlock(CURSOR.block, CURSOR.hash);
      await store.pinDepositTokens([TOKEN_A], rescanFrom().fn);
      await seed(store, record(SIPA_A, { day: 7 }));
      await seed(store, record(SIPA_B, { day: 5 }));
      await seed(store, record(SIPA_C, { day: 3, sipaState: SIPAState.FUNDED }));

      const rescan = rescanFrom();
      await store.pinDepositTokens([TOKEN_B, TOKEN_A], rescan.fn);

      // Only an unfunded resolution waits for a deposit that the watcher did not scan for.
      expect(rescan.days).toEqual([5]);
      expect(await store.getLastScannedBlock()).toEqual(TARGET);
      const again = rescanFrom();
      await store.pinDepositTokens([TOKEN_A, TOKEN_B], again.fn);
      expect(again.days).toEqual([]);
    });

    it('keeps a cursor that is already below the rescan start', async () => {
      await store.setLastScannedBlock(TARGET.block, TARGET.hash);
      await store.pinDepositTokens([TOKEN_A], rescanFrom().fn);
      await seed(store, record(SIPA_A, { day: 5 }));

      await store.pinDepositTokens([TOKEN_A, TOKEN_B], rescanFrom(CURSOR).fn);

      expect(await store.getLastScannedBlock()).toEqual(TARGET);
    });

    it('pins an added token with no rescan when no resolution is unfunded', async () => {
      await store.setLastScannedBlock(CURSOR.block, CURSOR.hash);
      await store.pinDepositTokens([TOKEN_A], rescanFrom().fn);
      await seed(store, record(SIPA_A, { day: 5, sipaState: SIPAState.BROADCASTED }));

      const rescan = rescanFrom();
      await store.pinDepositTokens([TOKEN_A, TOKEN_B], rescan.fn);

      expect(rescan.days).toEqual([]);
      expect(await store.getLastScannedBlock()).toEqual(CURSOR);
      await expect(store.pinDepositTokens([TOKEN_A], rescanFrom().fn)).rejects.toThrow(/deposit tokens changed/);
    });

    it('keeps the old pin and the cursor when the rescan start fails', async () => {
      await store.setLastScannedBlock(CURSOR.block, CURSOR.hash);
      await store.pinDepositTokens([TOKEN_A], rescanFrom().fn);
      await seed(store, record(SIPA_A, { day: 5 }));

      await expect(
        store.pinDepositTokens([TOKEN_A, TOKEN_B], () => Promise.reject(new Error('rpc down'))),
      ).rejects.toThrow('rpc down');

      expect(await store.getLastScannedBlock()).toEqual(CURSOR);
      // The next start sees the same added token and tries the rescan again.
      const rescan = rescanFrom();
      await store.pinDepositTokens([TOKEN_A, TOKEN_B], rescan.fn);
      expect(rescan.days).toEqual([5]);
    });

    it('rejects a removed token and keeps the pin', async () => {
      await store.pinDepositTokens([TOKEN_A, TOKEN_B], rescanFrom().fn);
      await expect(store.pinDepositTokens([TOKEN_A], rescanFrom().fn)).rejects.toThrow(/deposit tokens changed/);
      await expect(store.pinDepositTokens([TOKEN_A, TOKEN_B], rescanFrom().fn)).resolves.toBeUndefined();
    });

    it('rejects a set that adds one token and removes another', async () => {
      await store.pinDepositTokens([TOKEN_A, TOKEN_B], rescanFrom().fn);
      await expect(store.pinDepositTokens([TOKEN_A, TOKEN_C], rescanFrom().fn)).rejects.toThrow(
        /deposit tokens changed/,
      );
    });
  });
}

describeResolverStoreContract('LmdbResolverStore', {
  openStore: () => LmdbResolverStore.openEphemeral(),
  setNonceCount: async (store, user, day, n) => {
    const counters = (store as unknown as { nonces: AztecAsyncMap<string, number> }).nonces;
    await counters.set(`${user}:${day}`, n);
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
      await pool.query('TRUNCATE nonces, resolutions, last_scanned_block, deposit_tokens, watcher_heartbeat');
      return store;
    },
    setNonceCount: async (_store, user, day, n) => {
      await pool.query(
        'INSERT INTO nonces (user_address, day, n) VALUES ($1, $2, $3) ON CONFLICT (user_address, day) DO UPDATE SET n = $3',
        [user, day, n],
      );
    },
  });

  it('accepts the mainnet deposit tokens against a pin that an operator wrote by hand', async () => {
    const store = await PgResolverStore.open(PG_URL!, { poolMax: 5 });
    try {
      await pool.query('TRUNCATE nonces, resolutions, last_scanned_block, deposit_tokens, watcher_heartbeat');
      await pool.query('INSERT INTO deposit_tokens (id, tokens) VALUES (TRUE, $1)', [
        '0x6b175474e89094c44da98b954eedeac495271d0f,0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48,0xdac17f958d2ee523a2206206994597c13d831ec7',
      ]);
      await store.setLastScannedBlock(1000n, '0x03e8' as Hex);
      await seed(store, record(SIPA_A, { day: 5 }));

      await store.pinDepositTokens(MAINNET_DEPOSIT_TOKENS, () => Promise.reject(new Error('no rescan expected')));

      expect(await store.getLastScannedBlock()).toEqual({ block: 1000n, hash: '0x03e8' });
    } finally {
      await store.close();
    }
  });
});
