import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { AztecAsyncMap } from '@aztec-labs/kv-store';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import type { Hex } from 'viem';

import { LmdbResolverStore } from './lmdb_resolver_store.js';
import { PgResolverStore } from './pg_resolver_store.js';
import { MAX_BROADCAST_ERROR_LENGTH, type ResolverStore, SIPAState } from './resolver_store.js';
import { record, seed } from './test_helpers.js';

const USER = '0x00000000000000000000000000000000000000000000000000000000000a11ce' as Hex;

const SIPA_A = EthAddress.fromString('0x0000000000000000000000000000000000000001');
const SIPA_B = EthAddress.fromString('0x0000000000000000000000000000000000000002');
const FUNDED_AT = new Date('2026-08-22T12:00:00.000Z');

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

      await store.flipToFunded([SIPA_A, SIPA_B], FUNDED_AT); // unknown SIPA_B is skipped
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

      await store.flipToFunded([SIPA_A], new Date()); // already past UNFUNDED: skipped
      expect((await store.getResolution(SIPA_A))!.sipaState).toBe(SIPAState.BROADCASTED);
    });

    it('records fundedAt on the first funding and keeps it through a dropped broadcast', async () => {
      await store.putResolution(record(SIPA_A));
      await store.flipToFunded([SIPA_A], FUNDED_AT);
      expect((await store.getResolution(SIPA_A))!.fundedAt).toEqual(FUNDED_AT);

      await store.flipToBroadcasted(SIPA_A, TxHash.fromString('0xbeef'));
      await store.revertToFunded(SIPA_A);
      await store.flipToFunded([SIPA_A], new Date()); // already funded: skipped
      expect((await store.getResolution(SIPA_A))!.fundedAt).toEqual(FUNDED_AT);
    });

    it('counts broadcast failures, keeps the truncated last error, and clears both on a new resolution', async () => {
      await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
      expect((await store.getResolution(SIPA_A))!.broadcastAttempts).toBeUndefined();

      await store.recordBroadcastFailure(SIPA_A, 'first');
      await store.recordBroadcastFailure(SIPA_A, 'x'.repeat(MAX_BROADCAST_ERROR_LENGTH + 10));
      const stored = (await store.getResolution(SIPA_A))!;
      expect(stored.broadcastAttempts).toBe(2);
      expect(stored.lastBroadcastError).toBe('x'.repeat(MAX_BROADCAST_ERROR_LENGTH));

      await store.putResolution(record(SIPA_A));
      expect(await store.getResolution(SIPA_A)).toEqual(record(SIPA_A));
    });

    it('reports the oldest fundedAt without blocked or broadcast resolutions', async () => {
      expect(await store.getOldestFundedAt()).toBeUndefined();

      const at = (minutes: number) => new Date(FUNDED_AT.getTime() + minutes * 60_000);
      const sipa = (n: number) => EthAddress.fromString(`0x${n.toString(16).padStart(40, '0')}`);
      await seed(store, record(sipa(1), { sipaState: SIPAState.FUNDED, fundedAt: at(0) }));
      await seed(store, record(sipa(2), { sipaState: SIPAState.FUNDED, fundedAt: at(30) }));
      await seed(store, record(sipa(3), { sipaState: SIPAState.FUNDED, fundedAt: at(90) }));
      await seed(store, record(sipa(4), { sipaState: SIPAState.FUNDED, fundedAt: at(-60) }));
      await store.blockResolution(sipa(4));
      await seed(store, record(sipa(5), { sipaState: SIPAState.BROADCASTED, fundedAt: at(-60) }));
      await seed(store, record(sipa(6)));

      expect(await store.getOldestFundedAt()).toEqual(at(0));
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

    beforeEach(async () => {
      store = await openStore();
    });
    afterEach(async () => {
      await store.close();
    });

    it('pins the set on first use and accepts it again', async () => {
      await expect(store.pinDepositTokens([TOKEN_A, TOKEN_B])).resolves.toEqual([]);
      await expect(store.pinDepositTokens([TOKEN_A, TOKEN_B])).resolves.toEqual([]);
    });

    it('ignores ordering', async () => {
      await store.pinDepositTokens([TOKEN_A, TOKEN_B]);
      await expect(store.pinDepositTokens([TOKEN_B, TOKEN_A])).resolves.toEqual([]);
    });

    it('grows the pin by an added token and returns it once', async () => {
      await store.pinDepositTokens([TOKEN_A]);
      await expect(store.pinDepositTokens([TOKEN_A, TOKEN_B])).resolves.toEqual([TOKEN_B]);
      await expect(store.pinDepositTokens([TOKEN_A, TOKEN_B])).resolves.toEqual([]);
      await expect(store.pinDepositTokens([TOKEN_A])).rejects.toThrow(/were removed/);
    });

    it('rejects a removed token', async () => {
      await store.pinDepositTokens([TOKEN_A, TOKEN_B]);
      await expect(store.pinDepositTokens([TOKEN_A])).rejects.toThrow(/were removed/);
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

describe('LmdbResolverStore migration', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'resolver-store-'));
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('backfills fundedAt on a funded record that has none when the store reopens', async () => {
    const first = await LmdbResolverStore.open(dataDir);
    await seed(first, record(SIPA_A, { sipaState: SIPAState.FUNDED }));
    await seed(first, record(SIPA_B));
    const resolutions = (first as unknown as { resolutions: AztecAsyncMap<string, { fundedAt?: number }> }).resolutions;
    const { fundedAt: _fundedAt, ...legacy } = (await resolutions.getAsync(SIPA_A.toString()))!;
    await resolutions.set(SIPA_A.toString(), legacy);
    await first.close();

    const before = Date.now();
    const reopened = await LmdbResolverStore.open(dataDir);
    try {
      const fundedAt = (await reopened.getResolution(SIPA_A))!.fundedAt!;
      expect(fundedAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(fundedAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect((await reopened.getResolution(SIPA_B))!.fundedAt).toBeUndefined();
    } finally {
      await reopened.close();
    }
  });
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

  it('keeps a resolution written before the forwarding table, and writes new ones with the table', async () => {
    const schema = 'oxide_forwarding_table_migration';
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(`
      CREATE TABLE ${schema}.resolutions (
        sipa TEXT PRIMARY KEY,
        recipient_commitment TEXT NOT NULL,
        shared_secret_salt TEXT NOT NULL,
        recovery_commitment TEXT NOT NULL,
        recipient_l2_address TEXT NOT NULL,
        rollup_version BIGINT NOT NULL,
        portal TEXT NOT NULL,
        day INTEGER NOT NULL,
        nonce INTEGER NOT NULL,
        sipa_state TEXT NOT NULL,
        broadcast_tx_hash TEXT
      )`);
    await pool.query(
      `INSERT INTO ${schema}.resolutions VALUES ($1, '0x', '0x', '0x', '0x', 1, $2, 1, 0, 'funded', NULL)`,
      [SIPA_A.toString(), EthAddress.random().toString()],
    );

    const store = await PgResolverStore.open(PG_URL!, { poolMax: 2, schema });
    try {
      expect((await store.getResolution(SIPA_A))?.forwardingTable).toBeUndefined();
      // The funded row is backfilled with the migration time.
      expect((await store.getResolution(SIPA_A))?.fundedAt).toBeInstanceOf(Date);
      expect(await store.getOldestFundedAt()).toEqual((await store.getResolution(SIPA_A))?.fundedAt);
      const table = EthAddress.random();
      await store.putResolution(record(SIPA_B, { forwardingTable: table }));
      expect((await store.getResolution(SIPA_B))?.forwardingTable).toEqual(table);
    } finally {
      await store.close();
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });
});
