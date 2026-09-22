import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { TxHash } from '@aztec/stdlib/tx';

import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { readFile } from 'node:fs/promises';
import pg from 'pg';
import type { Hex } from 'viem';

import { EXPIRATION_TIME_DAYS, type ResolutionRecord, type ResolverStore, SIPAState } from './resolver_store.js';

export type PgResolverStoreOptions = {
  /** Pool size. The gateway runs 1 connection per instance; the watcher a small handful. */
  poolMax: number;
  schema?: string;
  /** CA bundle for TLS to the server (the baked RDS bundle in prod). Absent → no TLS (local dev/CI). */
  caPath?: string;
};

type ResolutionRow = {
  sipa: string;
  recipient_commitment: string;
  shared_secret_salt: string;
  recovery_commitment: string;
  recipient_l2_address: string;
  rollup_version: string;
  portal: string;
  day: number;
  nonce: number;
  sipa_state: string;
  broadcast_tx_hash: string | null;
};

function resolutionFromRow(row: ResolutionRow): ResolutionRecord {
  return {
    recipientCommitment: row.recipient_commitment as Hex,
    sharedSecretSalt: row.shared_secret_salt as Hex,
    recoveryCommitment: row.recovery_commitment as Hex,
    recipientL2Address: row.recipient_l2_address as Hex,
    rollupVersion: BigInt(row.rollup_version),
    portal: EthAddress.fromString(row.portal),
    sipa: EthAddress.fromString(row.sipa),
    day: row.day,
    nonce: row.nonce,
    sipaState: row.sipa_state as SIPAState,
    ...(row.broadcast_tx_hash === null ? {} : { broadcastTxHash: row.broadcast_tx_hash }),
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
  private constructor(
    private readonly pool: pg.Pool,
    private readonly schema?: string,
  ) {}

  #table(name: string): string {
    return this.schema ? `"${this.schema}"."${name}"` : name;
  }

  static async open(url: string, options: PgResolverStoreOptions): Promise<PgResolverStore> {
    if (options.schema && !/^[a-z][a-z0-9_]{0,62}$/.test(options.schema)) {
      throw new Error('The resolver database schema must be a lowercase SQL identifier.');
    }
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
    const store = new PgResolverStore(pool, options.schema);
    try {
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `oxide-resolver:${options.schema ?? 'default'}`,
        ]);
        if (options.schema) {
          await connection.query(`CREATE SCHEMA IF NOT EXISTS "${options.schema}"`);
        }
        await store.#migrate(connection);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      } finally {
        connection.release();
      }
    } catch (err) {
      await pool.end();
      throw err;
    }
    return store;
  }

  async #migrate(connection: pg.PoolClient): Promise<void> {
    await connection.query(`
      CREATE TABLE IF NOT EXISTS ${this.#table('nonce_counters')} (
        node TEXT NOT NULL,
        day INTEGER NOT NULL,
        next_counter INTEGER NOT NULL,
        day_key_id TEXT NOT NULL,
        PRIMARY KEY (node, day)
      );
      CREATE TABLE IF NOT EXISTS ${this.#table('resolutions')} (
        sipa TEXT PRIMARY KEY,
        recipient_commitment TEXT NOT NULL,
        shared_secret_salt TEXT NOT NULL,
        recovery_commitment TEXT NOT NULL,
        recipient_l2_address TEXT NOT NULL,
        rollup_version BIGINT NOT NULL,
        portal TEXT NOT NULL,
        day INTEGER NOT NULL,
        nonce INTEGER NOT NULL,
        sipa_state TEXT NOT NULL CHECK (sipa_state IN ('unfunded', 'funded', 'broadcasted', 'blocked')),
        broadcast_tx_hash TEXT
      );
      -- Databases already in service carry a NOT NULL deposit_fee_store, which nothing supplies any more.
      ALTER TABLE ${this.#table('resolutions')} DROP COLUMN IF EXISTS deposit_fee_store;
      -- Databases already in service named the column recovery_address. An old value is a 20-byte address; abi.encode
      -- left-pads it to the same 32 bytes the SIPA was deployed with, so it broadcasts unchanged as a commitment.
      DO $$ BEGIN
        ALTER TABLE ${this.#table('resolutions')} RENAME COLUMN recovery_address TO recovery_commitment;
      EXCEPTION WHEN undefined_column THEN NULL;
      END $$;
      -- Databases already in service named the column deposit_pool, before SIPAs settled straight into the Portal.
      DO $$ BEGIN
        ALTER TABLE ${this.#table('resolutions')} RENAME COLUMN deposit_pool TO portal;
      EXCEPTION WHEN undefined_column THEN NULL;
      END $$;
      CREATE INDEX IF NOT EXISTS resolutions_sipa_state_day_idx ON ${this.#table('resolutions')} (sipa_state, day);
      CREATE TABLE IF NOT EXISTS ${this.#table('last_scanned_block')} (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
        block BIGINT NOT NULL,
        hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${this.#table('deposit_tokens')} (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
        tokens TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${this.#table('watcher_heartbeat')} (
        id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
        last_successful_poll_at TIMESTAMPTZ NOT NULL
      );
    `);
  }

  async allocateNonceCounter(node: Hex, day: number, dayKeyId: Hex): Promise<number> {
    // Single-statement upsert-increment so concurrent gateway instances can't be handed the same counter — duplicates
    // would derive the same SIPA, colliding two resolutions on one SIPA and breaking unlinkability. The WHERE filters
    // out an exhausted counter and a day-key mismatch, both surfacing as zero rows and classified fail-closed below.
    const res = await this.pool.query<{ counter: number }>({
      text: `
        INSERT INTO ${this.#table('nonce_counters')} (node, day, next_counter, day_key_id) VALUES ($1, $2, 1, $3)
        ON CONFLICT (node, day) DO UPDATE SET next_counter = nonce_counters.next_counter + 1
          WHERE nonce_counters.day_key_id = $3 AND nonce_counters.next_counter < $4
        RETURNING next_counter - 1 AS counter
      `,
      values: [node, day, dayKeyId, MAX_NONCE],
    });
    if (res.rowCount === 0) {
      throw await this.#classifyFailedAllocation(node, day, dayKeyId);
    }
    return res.rows[0].counter;
  }

  /** The row exists, its day key never changes and its counter only grows, so a later read classifies safely. */
  async #classifyFailedAllocation(node: Hex, day: number, dayKeyId: Hex): Promise<Error> {
    const key = `${node}:${day}`;
    const res = await this.pool.query<{ next_counter: number; day_key_id: string }>({
      text: `SELECT next_counter, day_key_id FROM ${this.#table('nonce_counters')} WHERE node = $1 AND day = $2`,
      values: [node, day],
    });
    const row = res.rows[0];
    if (!row) {
      return new Error(`nonce counter row missing after failed allocation for ${key}`);
    }
    if (row.day_key_id !== dayKeyId) {
      // Fail closed: handing out a counter under a different day key would repeat already-issued nonces.
      return new Error(`nonce day key mismatch for ${key}`);
    }
    if (row.next_counter === MAX_NONCE) {
      return new Error(`nonce space exhausted for ${key}`);
    }
    return new Error(`nonce counter state corrupt for ${key}: ${row.next_counter}`);
  }

  async putResolution(record: Omit<ResolutionRecord, 'sipaState'>): Promise<void> {
    await this.pool.query({
      text: `
        INSERT INTO ${this.#table('resolutions')} (sipa, recipient_commitment, shared_secret_salt, recovery_commitment, recipient_l2_address,
          rollup_version, portal, day, nonce, sipa_state, broadcast_tx_hash)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'unfunded', NULL)
        ON CONFLICT (sipa) DO UPDATE SET
          recipient_commitment = EXCLUDED.recipient_commitment,
          shared_secret_salt = EXCLUDED.shared_secret_salt,
          recovery_commitment = EXCLUDED.recovery_commitment,
          recipient_l2_address = EXCLUDED.recipient_l2_address,
          rollup_version = EXCLUDED.rollup_version,
          portal = EXCLUDED.portal,
          day = EXCLUDED.day,
          nonce = EXCLUDED.nonce,
          sipa_state = 'unfunded',
          broadcast_tx_hash = NULL
      `,
      values: [
        record.sipa.toString(),
        record.recipientCommitment,
        record.sharedSecretSalt,
        record.recoveryCommitment,
        record.recipientL2Address,
        record.rollupVersion.toString(),
        record.portal.toString(),
        record.day,
        record.nonce,
      ],
    });
  }

  async flipToFunded(sipas: EthAddress[]): Promise<void> {
    if (sipas.length === 0) {
      return;
    }
    await this.pool.query({
      text: `UPDATE ${this.#table('resolutions')} SET sipa_state = 'funded' WHERE sipa = ANY($1) AND sipa_state = 'unfunded'`,
      values: [sipas.map(s => s.toString())],
    });
  }

  async flipToBroadcasted(sipa: EthAddress, broadcastTxHash: TxHash): Promise<void> {
    const res = await this.pool.query({
      text: `UPDATE ${this.#table('resolutions')} SET sipa_state = 'broadcasted', broadcast_tx_hash = $2 WHERE sipa = $1`,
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
        UPDATE ${this.#table('resolutions')} SET sipa_state = 'funded', broadcast_tx_hash = NULL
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
      text: `SELECT * FROM ${this.#table('resolutions')} WHERE sipa = $1`,
      values: [sipa.toString()],
    });
    return res.rows[0] ? resolutionFromRow(res.rows[0]) : undefined;
  }

  async blockResolution(sipa: EthAddress): Promise<void> {
    const res = await this.pool.query({
      text: `UPDATE ${this.#table('resolutions')} SET sipa_state = 'blocked' WHERE sipa = $1 AND sipa_state = 'funded'`,
      values: [sipa.toString()],
    });
    if (res.rowCount === 0) {
      const state = (await this.getResolution(sipa))?.sipaState;
      throw new Error(`blockResolution: SIPA ${sipa} is not in FUNDED state (got ${state})`);
    }
  }

  async #resolutionsInState(state: SIPAState): Promise<ResolutionRecord[]> {
    const res = await this.pool.query<ResolutionRow>({
      text: `SELECT * FROM ${this.#table('resolutions')} WHERE sipa_state = $1`,
      values: [state],
    });
    return res.rows.map(resolutionFromRow);
  }

  async getUnfundedSIPAs(): Promise<EthAddress[]> {
    const res = await this.pool.query<{ sipa: string }>({
      text: `SELECT sipa FROM ${this.#table('resolutions')} WHERE sipa_state = 'unfunded'`,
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
      text: `SELECT sipa_state, count(*) AS n FROM ${this.#table('resolutions')} GROUP BY sipa_state`,
    });
    return Object.fromEntries(res.rows.map(row => [row.sipa_state, Number(row.n)]));
  }

  async setLastScannedBlock(block: bigint, hash: Hex): Promise<void> {
    await this.pool.query({
      text: `
        INSERT INTO ${this.#table('last_scanned_block')} (id, block, hash) VALUES (TRUE, $1, $2)
        ON CONFLICT (id) DO UPDATE SET block = EXCLUDED.block, hash = EXCLUDED.hash
      `,
      values: [block.toString(), hash],
    });
  }

  async getLastScannedBlock(): Promise<{ block: bigint; hash: Hex } | undefined> {
    const res = await this.pool.query<{ block: string; hash: string }>({
      text: `SELECT block, hash FROM ${this.#table('last_scanned_block')}`,
    });
    return res.rows[0] ? { block: BigInt(res.rows[0].block), hash: res.rows[0].hash as Hex } : undefined;
  }

  async setWatcherHeartbeat(at: Date): Promise<void> {
    await this.pool.query({
      text: `
        INSERT INTO ${this.#table('watcher_heartbeat')} (id, last_successful_poll_at) VALUES (TRUE, $1)
        ON CONFLICT (id) DO UPDATE SET last_successful_poll_at = EXCLUDED.last_successful_poll_at
      `,
      values: [at],
    });
  }

  async getWatcherHeartbeat(): Promise<Date | undefined> {
    const res = await this.pool.query<{ last_successful_poll_at: Date }>({
      text: `SELECT last_successful_poll_at FROM ${this.#table('watcher_heartbeat')}`,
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
      text: `INSERT INTO ${this.#table('deposit_tokens')} (id, tokens) VALUES (TRUE, $1) ON CONFLICT (id) DO NOTHING`,
      values: [configured],
    });
    const res = await this.pool.query<{ tokens: string }>({
      text: `SELECT tokens FROM ${this.#table('deposit_tokens')}`,
    });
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
      text: `DELETE FROM ${this.#table('nonce_counters')} WHERE day < $1`,
      values: [currentDay - EXPIRATION_TIME_DAYS],
    });
    return res.rowCount ?? 0;
  }

  async pruneFinalized(sipa: EthAddress): Promise<void> {
    const res = await this.pool.query({
      text: `DELETE FROM ${this.#table('resolutions')} WHERE sipa = $1 AND sipa_state = 'broadcasted'`,
      values: [sipa.toString()],
    });
    if (res.rowCount === 0) {
      // Only BROADCASTED SIPAs finalize and they are never deleted otherwise, so anything else here is a bug.
      const state = (await this.getResolution(sipa))?.sipaState;
      throw new Error(`pruneFinalized: SIPA ${sipa} is not in BROADCASTED state (got ${state})`);
    }
  }

  async pruneExpired(currentDay: number): Promise<number> {
    const res = await this.pool.query({
      text: `DELETE FROM ${this.#table('resolutions')} WHERE sipa_state = 'unfunded' AND day < $1`,
      values: [currentDay - EXPIRATION_TIME_DAYS],
    });
    return res.rowCount ?? 0;
  }
}
