import { EthAddress } from '@aztec/foundation/eth-address';
import type { AztecAsyncMap } from '@aztec/kv-store';
import { TxHash } from '@aztec/stdlib/tx';

import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import type { Hex } from 'viem';

import { LmdbResolverStore } from './lmdb_resolver_store.js';
import { PgResolverStore } from './pg_resolver_store.js';
import { type ResolverStore, SIPAState } from './resolver_store.js';
import { record, seed } from './test_helpers.js';

const NODE = '0x00000000000000000000000000000000000000000000000000000000000a11ce' as Hex;
const OTHER_NODE = '0x0000000000000000000000000000000000000000000000000000000000000b0b' as Hex;
const DAY_KEY = '0x1111111111111111111111111111111111111111111111111111111111111111' as Hex;
const OTHER_DAY_KEY = '0x2222222222222222222222222222222222222222222222222222222222222222' as Hex;

const SIPA_A = EthAddress.fromString('0x0000000000000000000000000000000000000001');
const SIPA_B = EthAddress.fromString('0x0000000000000000000000000000000000000002');

type ContractHooks = {
  openStore: () => Promise<ResolverStore>;
  /** Backdoor into the counter row so exhaustion and corruption are seedable without MAX_NONCE allocations. */
  setNonceCounter: (store: ResolverStore, node: Hex, day: number, n: number, dayKeyId: Hex) => Promise<void>;
};

/** Behavior every ResolverStore backend must satisfy; each backend instantiates it below. */
function describeResolverStoreContract(name: string, { openStore, setNonceCounter }: ContractHooks): void {
  describe(`${name} nonce counters`, () => {
    let store: ResolverStore;

    beforeEach(async () => {
      store = await openStore();
    });
    afterEach(async () => {
      await store.close();
    });

    it('hands out sequential counters starting at 0', async () => {
      expect(await store.allocateNonceCounter(NODE, 100, DAY_KEY)).toBe(0);
      expect(await store.allocateNonceCounter(NODE, 100, DAY_KEY)).toBe(1);
      expect(await store.allocateNonceCounter(NODE, 100, DAY_KEY)).toBe(2);
    });

    it('counters are namespaced per (node, day)', async () => {
      expect(await store.allocateNonceCounter(NODE, 100, DAY_KEY)).toBe(0);
      expect(await store.allocateNonceCounter(NODE, 101, OTHER_DAY_KEY)).toBe(0);
      expect(await store.allocateNonceCounter(OTHER_NODE, 100, DAY_KEY)).toBe(0);
      expect(await store.allocateNonceCounter(NODE, 100, DAY_KEY)).toBe(1);
    });

    // Without per-key serialization, concurrent read-modify-writes would reuse a counter. Firing 50 at once must
    // still yield a gapless 0..49, proving each call saw the prior write.
    it('concurrent allocations never collide', async () => {
      const results = await Promise.all(Array.from({ length: 50 }, () => store.allocateNonceCounter(NODE, 7, DAY_KEY)));
      expect(new Set(results).size).toBe(50);
      expect([...results].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i));
    });

    // A rotated or restored `K_nonce_master` derives a different day key; handing out counters under it would
    // repeat already-issued nonces, so the row must fail closed instead.
    it('rejects an allocation under a different day key and keeps serving the pinned one', async () => {
      expect(await store.allocateNonceCounter(NODE, 100, DAY_KEY)).toBe(0);
      await expect(store.allocateNonceCounter(NODE, 100, OTHER_DAY_KEY)).rejects.toThrow('nonce day key mismatch');
      expect(await store.allocateNonceCounter(NODE, 100, DAY_KEY)).toBe(1);
    });

    it('throws once the counter space is exhausted', async () => {
      await setNonceCounter(store, NODE, 9, MAX_NONCE, DAY_KEY);
      await expect(store.allocateNonceCounter(NODE, 9, DAY_KEY)).rejects.toThrow('nonce space exhausted');
    });

    it('fails closed on a corrupt counter beyond the domain', async () => {
      await setNonceCounter(store, NODE, 9, MAX_NONCE + 1, DAY_KEY);
      await expect(store.allocateNonceCounter(NODE, 9, DAY_KEY)).rejects.toThrow('nonce counter state corrupt');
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
        await store.allocateNonceCounter(NODE, day, DAY_KEY);
      }
      expect(await store.pruneNonces(12)).toBe(1);
      // The pruned day's counter restarts at 0; the kept days continue where they left off.
      expect(await store.allocateNonceCounter(NODE, 10, DAY_KEY)).toBe(0);
      expect(await store.allocateNonceCounter(NODE, 11, DAY_KEY)).toBe(1);
      expect(await store.allocateNonceCounter(NODE, 12, DAY_KEY)).toBe(1);
    });

    // A pruned day is outside the acceptance window, so a fresh row under a rotated key is safe — nothing it can
    // collide with is still redeemable.
    it('a pruned day re-pins under a new day key', async () => {
      await store.allocateNonceCounter(NODE, 10, DAY_KEY);
      await store.pruneNonces(12);
      expect(await store.allocateNonceCounter(NODE, 10, OTHER_DAY_KEY)).toBe(0);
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

    it('flipToBroadcasted claims a funded record once, so a second writer cannot overwrite the tx hash', async () => {
      const winner = TxHash.fromString('0xaaaa');
      const loser = TxHash.fromString('0xbbbb');
      await seed(store, record(SIPA_A, { sipaState: SIPAState.FUNDED }));

      expect(await store.flipToBroadcasted(SIPA_A, winner)).toBe(true);
      expect(await store.flipToBroadcasted(SIPA_A, loser)).toBe(false);

      const stored = (await store.getResolution(SIPA_A))!;
      expect(stored.sipaState).toBe(SIPAState.BROADCASTED);
      expect(stored.broadcastTxHash).toBe(winner.toString());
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

type NonceCounterMap = AztecAsyncMap<string, { nextCounter: number; dayKeyId: string }>;

describeResolverStoreContract('LmdbResolverStore', {
  openStore: () => LmdbResolverStore.openEphemeral(),
  setNonceCounter: async (store, node, day, n, dayKeyId) => {
    const counters = (store as unknown as { nonceCounters: NonceCounterMap }).nonceCounters;
    await counters.set(`${node}:${day}`, { nextCounter: n, dayKeyId });
  },
});

// The counter is the one piece of state a crash must never rewind: a replayed counter re-derives an already-issued
// nonce and SIPA. The LMDB path reopens from disk, so an `all`-mode restart continues where it stopped.
describe('LmdbResolverStore durability', () => {
  it('counters and their pinned day key survive a reopen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'resolver-store-'));
    try {
      const first = await LmdbResolverStore.open(dir);
      expect(await first.allocateNonceCounter(NODE, 5, DAY_KEY)).toBe(0);
      await first.close();

      const second = await LmdbResolverStore.open(dir);
      try {
        expect(await second.allocateNonceCounter(NODE, 5, DAY_KEY)).toBe(1);
        await expect(second.allocateNonceCounter(NODE, 5, OTHER_DAY_KEY)).rejects.toThrow('nonce day key mismatch');
      } finally {
        await second.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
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
      await pool.query('TRUNCATE nonce_counters, resolutions, last_scanned_block, deposit_tokens, watcher_heartbeat');
      return store;
    },
    setNonceCounter: async (_store, node, day, n, dayKeyId) => {
      await pool.query(
        `INSERT INTO nonce_counters (node, day, next_counter, day_key_id) VALUES ($1, $2, $3, $4)
         ON CONFLICT (node, day) DO UPDATE SET next_counter = $3, day_key_id = $4`,
        [node, day, n, dayKeyId],
      );
    },
  });
});
