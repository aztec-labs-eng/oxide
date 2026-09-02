import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { TxHash } from '@aztec/stdlib/tx';

import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { readFile } from 'node:fs/promises';
import pg from 'pg';
import type { Hex } from 'viem';

import {
  CACHED_PROOF_CLAIM_TIMEOUT_MS,
  type CachedProof,
  type CachedProofKey,
  EXPIRATION_TIME_DAYS,
  type KnownUser,
  type ResolutionRecord,
  type ResolutionRecordJson,
  type ResolverStore,
  SIPAState,
  resolutionFromJson,
  resolutionToJson,
} from './resolver_store.js';

export type PgResolverStoreOptions = {
  /** Pool size. The gateway runs 1 connection per instance; the watcher a small handful. */
  poolMax: number;
  /** CA bundle for TLS to the server (the baked RDS bundle in prod). Absent → no TLS (local dev/CI). */
  caPath?: string;
};

type ResolutionRow = {
  sipa: string;
  recipient_commitment: string;
  shared_secret_salt: string;
  recovery_address: string;
  recipient_l2_address: string;
  rollup_version: string;
  deposit_pool: string;
  deposit_fee_store: string;
  day: number;
  nonce: number;
  sipa_state: string;
  broadcast_tx_hash: string | null;
};

function resolutionFromRow(row: ResolutionRow): ResolutionRecord {
  return {
    recipientCommitment: row.recipient_commitment as Hex,
    sharedSecretSalt: row.shared_secret_salt as Hex,
    recoveryAddress: EthAddress.fromString(row.recovery_address),
    recipientL2Address: row.recipient_l2_address as Hex,
    rollupVersion: BigInt(row.rollup_version),
    depositPool: EthAddress.fromString(row.deposit_pool),
    depositFeeStore: EthAddress.fromString(row.deposit_fee_store),
    sipa: EthAddress.fromString(row.sipa),
    day: row.day,
    nonce: row.nonce,
    sipaState: row.sipa_state as SIPAState,
    ...(row.broadcast_tx_hash === null ? {} : { broadcastTxHash: row.broadcast_tx_hash }),
  };
}

/**
 * The resolution insert, shared by {@link PgResolverStore.putResolution} and the cache pop, which activates a
 * dormant row inside its own transaction.
 */
function putResolutionQuery(record: Omit<ResolutionRecord, 'sipaState'>): pg.QueryConfig {
  return {
    text: `
      INSERT INTO resolutions (sipa, recipient_commitment, shared_secret_salt, recovery_address, recipient_l2_address,
        rollup_version, deposit_pool, deposit_fee_store, day, nonce, sipa_state, broadcast_tx_hash)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'unfunded', NULL)
      ON CONFLICT (sipa) DO UPDATE SET
        recipient_commitment = EXCLUDED.recipient_commitment,
        shared_secret_salt = EXCLUDED.shared_secret_salt,
        recovery_address = EXCLUDED.recovery_address,
        recipient_l2_address = EXCLUDED.recipient_l2_address,
        rollup_version = EXCLUDED.rollup_version,
        deposit_pool = EXCLUDED.deposit_pool,
        deposit_fee_store = EXCLUDED.deposit_fee_store,
        day = EXCLUDED.day,
        nonce = EXCLUDED.nonce,
        sipa_state = 'unfunded',
        broadcast_tx_hash = NULL
    `,
    values: [
      record.sipa.toString(),
      record.recipientCommitment,
      record.sharedSecretSalt,
      record.recoveryAddress.toString(),
      record.recipientL2Address,
      record.rollupVersion.toString(),
      record.depositPool.toString(),
      record.depositFeeStore.toString(),
      record.day,
      record.nonce,
    ],
  };
}

/**
 * Postgres-backed {@link ResolverStore}: one shared store for the auto-scaling gateway fleet and the singleton
 * watcher. Every mutation is a single guarded statement so concurrent instances can't hand out duplicate nonces or
 * race a state flip.
 *
 * @dev Query configs never set `name`: named prepared statements pin an RDS Proxy client connection to one backend
 * connection, defeating pooling.
 */
export class PgResolverStore implements ResolverStore {
  private constructor(private readonly pool: pg.Pool) {}

  static async open(url: string, options: PgResolverStoreOptions): Promise<PgResolverStore> {
    const ssl = options.caPath ? { ca: await readFile(options.caPath, 'utf8') } : undefined;
    // Bounded well under the gateway's 30 s ceiling: a stalled store must fail a resolve fast instead of pinning a
    // concurrency slot until the Lambda timeout, and the singleton watcher must error and retry rather than wedge on a
    // half-open connection (which keepalive detects; the pg default waits forever on a dead peer).
    const pool = new pg.Pool({
      connectionString: url,
      max: options.poolMax,
      ssl,
      connectionTimeoutMillis: 5_000,
      // eslint-disable-next-line camelcase -- pg spells this option in snake_case
      query_timeout: 10_000,
      keepAlive: true,
    });
    // An idle pooled connection dropping (proxy recycle, failover) emits on the pool, and pg.Pool is a bare
    // EventEmitter — unhandled, that ends the process. The pool discards the dead client itself, so logging is the
    // whole handler; the next query dials fresh.
    const log = createLogger('oxide:resolver:store');
    pool.on('error', err => log.warn(`idle store connection dropped: ${err.message}`));
    const store = new PgResolverStore(pool);
    try {
      await store.#migrate();
    } catch (err) {
      await pool.end();
      throw err;
    }
    return store;
  }

  async #migrate(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS nonces (
        user_address TEXT NOT NULL,
        day INTEGER NOT NULL,
        n INTEGER NOT NULL,
        PRIMARY KEY (user_address, day)
      );
      CREATE TABLE IF NOT EXISTS resolutions (
        sipa TEXT PRIMARY KEY,
        recipient_commitment TEXT NOT NULL,
        shared_secret_salt TEXT NOT NULL,
        recovery_address TEXT NOT NULL,
        recipient_l2_address TEXT NOT NULL,
        rollup_version BIGINT NOT NULL,
        deposit_pool TEXT NOT NULL,
        deposit_fee_store TEXT NOT NULL,
        day INTEGER NOT NULL,
        nonce INTEGER NOT NULL,
        sipa_state TEXT NOT NULL CHECK (sipa_state IN ('unfunded', 'funded', 'broadcasted', 'blocked')),
        broadcast_tx_hash TEXT
      );
      CREATE INDEX IF NOT EXISTS resolutions_sipa_state_day_idx ON resolutions (sipa_state, day);
      CREATE TABLE IF NOT EXISTS last_scanned_block (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
        block BIGINT NOT NULL,
        hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deposit_tokens (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
        tokens TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watcher_heartbeat (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
        last_successful_poll_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cached_proofs (
        user_address TEXT NOT NULL,
        day INTEGER NOT NULL,
        context_hash TEXT NOT NULL,
        slot INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'ready')),
        nonce INTEGER,
        record JSONB,
        response BYTEA,
        claimed_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (user_address, day, context_hash, slot)
      );
      CREATE INDEX IF NOT EXISTS cached_proofs_day_idx ON cached_proofs (day);
      CREATE TABLE IF NOT EXISTS known_users (
        user_address TEXT PRIMARY KEY,
        seen_block BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS registry_cursor (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
        block BIGINT NOT NULL,
        hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sweep_cursor (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
        day INTEGER NOT NULL,
        after_user TEXT
      );
    `);
  }

  async nextNonce(userIdentifier: Hex, day: number): Promise<number> {
    // Single-statement upsert-increment so concurrent gateway instances can't be handed the same nonce — duplicates
    // would derive the same SIPA, colliding two resolutions on one SIPA and breaking unlinkability. The WHERE filters
    // out an exhausted counter, surfacing as zero rows.
    const res = await this.pool.query<{ nonce: number }>({
      text: `
        INSERT INTO nonces (user_address, day, n) VALUES ($1, $2, 1)
        ON CONFLICT (user_address, day) DO UPDATE SET n = nonces.n + 1 WHERE nonces.n < $3
        RETURNING n - 1 AS nonce
      `,
      values: [userIdentifier, day, MAX_NONCE],
    });
    if (res.rowCount === 0) {
      throw new Error(`nonce space exhausted for ${userIdentifier}:${day}`);
    }
    return res.rows[0].nonce;
  }

  async putResolution(record: Omit<ResolutionRecord, 'sipaState'>): Promise<void> {
    await this.pool.query(putResolutionQuery(record));
  }

  async flipToFunded(sipas: EthAddress[]): Promise<void> {
    if (sipas.length === 0) {
      return;
    }
    await this.pool.query({
      text: `UPDATE resolutions SET sipa_state = 'funded' WHERE sipa = ANY($1) AND sipa_state = 'unfunded'`,
      values: [sipas.map(s => s.toString())],
    });
  }

  async flipToBroadcasted(sipa: EthAddress, broadcastTxHash: TxHash): Promise<void> {
    const res = await this.pool.query({
      text: `UPDATE resolutions SET sipa_state = 'broadcasted', broadcast_tx_hash = $2 WHERE sipa = $1`,
      values: [sipa.toString(), broadcastTxHash.toString()],
    });
    if (res.rowCount === 0) {
      // Only funded SIPAs are broadcast and funded SIPAs are never deleted, so a missing record here is a bug.
      throw new Error(`flipToBroadcasted: no resolution for sipa ${sipa}`);
    }
  }

  async revertToFunded(sipa: EthAddress): Promise<void> {
    const res = await this.pool.query({
      text: `
        UPDATE resolutions SET sipa_state = 'funded', broadcast_tx_hash = NULL
        WHERE sipa = $1 AND sipa_state = 'broadcasted'
      `,
      values: [sipa.toString()],
    });
    if (res.rowCount === 0) {
      // Only BROADCASTED SIPAs are reverted and they are never deleted, so anything else here is a bug.
      const state = (await this.getResolution(sipa))?.sipaState;
      throw new Error(`revertToFunded: SIPA ${sipa} is not in BROADCASTED state (got ${state})`);
    }
  }

  async getResolution(sipa: EthAddress): Promise<ResolutionRecord | undefined> {
    const res = await this.pool.query<ResolutionRow>({
      text: `SELECT * FROM resolutions WHERE sipa = $1`,
      values: [sipa.toString()],
    });
    return res.rows[0] ? resolutionFromRow(res.rows[0]) : undefined;
  }

  async blockResolution(sipa: EthAddress): Promise<void> {
    const res = await this.pool.query({
      text: `UPDATE resolutions SET sipa_state = 'blocked' WHERE sipa = $1 AND sipa_state = 'funded'`,
      values: [sipa.toString()],
    });
    if (res.rowCount === 0) {
      const state = (await this.getResolution(sipa))?.sipaState;
      throw new Error(`blockResolution: SIPA ${sipa} is not in FUNDED state (got ${state})`);
    }
  }

  async #resolutionsInState(state: SIPAState): Promise<ResolutionRecord[]> {
    const res = await this.pool.query<ResolutionRow>({
      text: `SELECT * FROM resolutions WHERE sipa_state = $1`,
      values: [state],
    });
    return res.rows.map(resolutionFromRow);
  }

  async getUnfundedSIPAs(): Promise<EthAddress[]> {
    const res = await this.pool.query<{ sipa: string }>({
      text: `SELECT sipa FROM resolutions WHERE sipa_state = 'unfunded'`,
    });
    return res.rows.map(r => EthAddress.fromString(r.sipa));
  }

  getFundedResolutions(): Promise<ResolutionRecord[]> {
    return this.#resolutionsInState(SIPAState.FUNDED);
  }

  getBroadcastedResolutions(): Promise<ResolutionRecord[]> {
    return this.#resolutionsInState(SIPAState.BROADCASTED);
  }

  async countResolutionsByState(): Promise<Partial<Record<SIPAState, number>>> {
    const res = await this.pool.query<{ sipa_state: SIPAState; n: string }>({
      text: `SELECT sipa_state, count(*) AS n FROM resolutions GROUP BY sipa_state`,
    });
    return Object.fromEntries(res.rows.map(row => [row.sipa_state, Number(row.n)]));
  }

  async setLastScannedBlock(block: bigint, hash: Hex): Promise<void> {
    await this.pool.query({
      text: `
        INSERT INTO last_scanned_block (id, block, hash) VALUES (TRUE, $1, $2)
        ON CONFLICT (id) DO UPDATE SET block = EXCLUDED.block, hash = EXCLUDED.hash
      `,
      values: [block.toString(), hash],
    });
  }

  async getLastScannedBlock(): Promise<{ block: bigint; hash: Hex } | undefined> {
    const res = await this.pool.query<{ block: string; hash: string }>({
      text: `SELECT block, hash FROM last_scanned_block`,
    });
    return res.rows[0] ? { block: BigInt(res.rows[0].block), hash: res.rows[0].hash as Hex } : undefined;
  }

  async setWatcherHeartbeat(at: Date): Promise<void> {
    await this.pool.query({
      text: `
        INSERT INTO watcher_heartbeat (id, last_successful_poll_at) VALUES (TRUE, $1)
        ON CONFLICT (id) DO UPDATE SET last_successful_poll_at = EXCLUDED.last_successful_poll_at
      `,
      values: [at],
    });
  }

  async getWatcherHeartbeat(): Promise<Date | undefined> {
    const res = await this.pool.query<{ last_successful_poll_at: Date }>({
      text: `SELECT last_successful_poll_at FROM watcher_heartbeat`,
    });
    return res.rows[0]?.last_successful_poll_at;
  }

  async assertDepositTokensUnchanged(tokens: EthAddress[]): Promise<void> {
    const configured = tokens
      .map(t => t.toString())
      .sort()
      .join(',');
    // Insert-if-absent then read back: whichever concurrent caller wins the insert, both compare against the same
    // pinned row.
    await this.pool.query({
      text: `INSERT INTO deposit_tokens (id, tokens) VALUES (TRUE, $1) ON CONFLICT (id) DO NOTHING`,
      values: [configured],
    });
    const res = await this.pool.query<{ tokens: string }>({ text: `SELECT tokens FROM deposit_tokens` });
    const pinned = res.rows[0].tokens;
    if (pinned !== configured) {
      throw new Error(
        `deposit tokens changed from [${pinned.split(',').join(', ')}] to [${configured.split(',').join(', ')}]`,
      );
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  // PRUNE RELATED FUNCTIONALITY FOLLOWS

  async pruneNonces(currentDay: number): Promise<number> {
    const res = await this.pool.query({
      text: `DELETE FROM nonces WHERE day < $1`,
      values: [currentDay - EXPIRATION_TIME_DAYS],
    });
    return res.rowCount ?? 0;
  }

  async pruneFinalized(sipa: EthAddress): Promise<void> {
    const res = await this.pool.query({
      text: `DELETE FROM resolutions WHERE sipa = $1 AND sipa_state = 'broadcasted'`,
      values: [sipa.toString()],
    });
    if (res.rowCount === 0) {
      // Only BROADCASTED SIPAs finalize and they are never deleted otherwise, so anything else here is a bug.
      const state = (await this.getResolution(sipa))?.sipaState;
      throw new Error(`pruneFinalized: SIPA ${sipa} is not in BROADCASTED state (got ${state})`);
    }
  }

  async pruneExpired(currentDay: number): Promise<number> {
    const cutoff = currentDay - EXPIRATION_TIME_DAYS;
    const res = await this.pool.query({
      text: `DELETE FROM resolutions WHERE sipa_state = 'unfunded' AND day < $1`,
      values: [cutoff],
    });
    // Cache rows outside the window are dropped too. They are not counted: a dormant row was never a watched SIPA,
    // so counting it would inflate the never-funded metric. Only the consumed nonce is left behind.
    await this.pool.query({ text: `DELETE FROM cached_proofs WHERE day < $1`, values: [cutoff] });
    return res.rowCount ?? 0;
  }

  // PROOF CACHE

  async claimCachedProofSlot(key: CachedProofKey): Promise<boolean> {
    const values = [key.userAddress, key.day, key.contextHash, key.slot];
    // One guarded insert: whichever prover wins holds the slot, so a duplicate delivery costs no proof.
    const claimed = await this.pool.query({
      text: `
        INSERT INTO cached_proofs (user_address, day, context_hash, slot, state, claimed_at)
        VALUES ($1, $2, $3, $4, 'pending', now())
        ON CONFLICT DO NOTHING
      `,
      values,
    });
    if (claimed.rowCount === 1) {
      return true;
    }
    // A prover that died mid-proof must not hold the slot forever; a ready row is never reclaimed.
    const reclaimed = await this.pool.query({
      text: `
        UPDATE cached_proofs SET claimed_at = now()
        WHERE user_address = $1 AND day = $2 AND context_hash = $3 AND slot = $4
          AND state = 'pending' AND claimed_at < now() - ($5::double precision * interval '1 second')
      `,
      values: [...values, CACHED_PROOF_CLAIM_TIMEOUT_MS / 1000],
    });
    return reclaimed.rowCount === 1;
  }

  async fillCachedProof(
    key: CachedProofKey,
    nonce: number,
    record: Omit<ResolutionRecord, 'sipaState'>,
    response: Hex,
  ): Promise<boolean> {
    const res = await this.pool.query({
      text: `
        UPDATE cached_proofs SET state = 'ready', nonce = $5, record = $6, response = $7
        WHERE user_address = $1 AND day = $2 AND context_hash = $3 AND slot = $4 AND state = 'pending'
      `,
      values: [
        key.userAddress,
        key.day,
        key.contextHash,
        key.slot,
        nonce,
        JSON.stringify(resolutionToJson(record)),
        Buffer.from(response.slice(2), 'hex'),
      ],
    });
    return res.rowCount === 1;
  }

  async popCachedProof(userAddress: Hex, day: number, contextHash: Hex): Promise<Hex | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Delete and insert in one transaction: a served row is a watched resolution or it is not served at all.
      // SKIP LOCKED keeps two concurrent resolves for one user off the same row instead of serializing them.
      const popped = await client.query<{ record: ResolutionRecordJson; response: Buffer }>({
        text: `
          DELETE FROM cached_proofs WHERE (user_address, day, context_hash, slot) IN (
            SELECT user_address, day, context_hash, slot FROM cached_proofs
            WHERE user_address = $1 AND day = $2 AND context_hash = $3 AND state = 'ready'
            ORDER BY slot FOR UPDATE SKIP LOCKED LIMIT 1
          )
          RETURNING record, response
        `,
        values: [userAddress, day, contextHash],
      });
      if (popped.rowCount === 0) {
        await client.query('ROLLBACK');
        return undefined;
      }
      const row = popped.rows[0];
      await client.query(putResolutionQuery(resolutionFromJson(row.record)));
      await client.query('COMMIT');
      return `0x${row.response.toString('hex')}`;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async getCachedProof(key: CachedProofKey): Promise<CachedProof | undefined> {
    const res = await this.pool.query<{
      state: 'pending' | 'ready';
      nonce: number | null;
      record: ResolutionRecordJson | null;
      response: Buffer | null;
      claimed_at: Date;
    }>({
      text: `
        SELECT state, nonce, record, response, claimed_at FROM cached_proofs
        WHERE user_address = $1 AND day = $2 AND context_hash = $3 AND slot = $4
      `,
      values: [key.userAddress, key.day, key.contextHash, key.slot],
    });
    const row = res.rows[0];
    if (!row) {
      return undefined;
    }
    return {
      key,
      state: row.state,
      claimedAt: row.claimed_at,
      ...(row.nonce === null ? {} : { nonce: row.nonce }),
      ...(row.record === null ? {} : { record: resolutionFromJson(row.record) }),
      ...(row.response === null ? {} : { response: `0x${row.response.toString('hex')}` as Hex }),
    };
  }

  async upsertKnownUsers(users: KnownUser[]): Promise<void> {
    if (users.length === 0) {
      return;
    }
    // First-seen wins: the block is scan provenance, not a value later scans should move.
    await this.pool.query({
      text: `
        INSERT INTO known_users (user_address, seen_block)
        SELECT * FROM UNNEST($1::text[], $2::bigint[]) ON CONFLICT (user_address) DO NOTHING
      `,
      values: [users.map(u => u.userAddress), users.map(u => u.seenBlock.toString())],
    });
  }

  async pageKnownUsers(after: Hex | undefined, limit: number): Promise<Hex[]> {
    const res = await this.pool.query<{ user_address: string }>({
      text: `
        SELECT user_address FROM known_users
        WHERE $1::text IS NULL OR user_address > $1
        ORDER BY user_address LIMIT $2
      `,
      values: [after ?? null, limit],
    });
    return res.rows.map(r => r.user_address as Hex);
  }

  async countUsersWithoutCachedProof(day: number): Promise<number> {
    const res = await this.pool.query<{ n: string }>({
      text: `
        SELECT count(*) AS n FROM known_users k WHERE NOT EXISTS (
          SELECT 1 FROM cached_proofs c
          WHERE c.user_address = k.user_address AND c.day = $1 AND c.state = 'ready'
        )
      `,
      values: [day],
    });
    return Number(res.rows[0].n);
  }

  async setRegistryCursor(block: bigint, hash: Hex): Promise<void> {
    await this.pool.query({
      text: `
        INSERT INTO registry_cursor (id, block, hash) VALUES (TRUE, $1, $2)
        ON CONFLICT (id) DO UPDATE SET block = EXCLUDED.block, hash = EXCLUDED.hash
      `,
      values: [block.toString(), hash],
    });
  }

  async getRegistryCursor(): Promise<{ block: bigint; hash: Hex } | undefined> {
    const res = await this.pool.query<{ block: string; hash: string }>({
      text: `SELECT block, hash FROM registry_cursor`,
    });
    return res.rows[0] ? { block: BigInt(res.rows[0].block), hash: res.rows[0].hash as Hex } : undefined;
  }

  async setSweepCursor(day: number, afterUser: Hex | undefined): Promise<void> {
    await this.pool.query({
      text: `
        INSERT INTO sweep_cursor (id, day, after_user) VALUES (TRUE, $1, $2)
        ON CONFLICT (id) DO UPDATE SET day = EXCLUDED.day, after_user = EXCLUDED.after_user
      `,
      values: [day, afterUser ?? null],
    });
  }

  async getSweepCursor(): Promise<{ day: number; afterUser?: Hex } | undefined> {
    const res = await this.pool.query<{ day: number; after_user: string | null }>({
      text: `SELECT day, after_user FROM sweep_cursor`,
    });
    const row = res.rows[0];
    if (!row) {
      return undefined;
    }
    return { day: row.day, ...(row.after_user === null ? {} : { afterUser: row.after_user as Hex }) };
  }
}
