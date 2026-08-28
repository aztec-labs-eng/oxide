import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';
import { TxHash } from '@aztec/stdlib/tx';

import {
  type DiscoveryCursor,
  type WithdrawalJob,
  type WithdrawalPortalContext,
  portalId,
} from '@oxide/atlatl-oxide/types.js';
import {
  type JobQuery,
  MAX_CURSOR_HISTORY,
  type NewWithdrawalJob,
  type WithdrawalJobStore,
  matchesQuery,
} from '@oxide/atlatl-oxide/withdrawal_store.js';

import type { Database } from 'sqlite';
import type { Database as Sqlite3Database, Statement as Sqlite3Statement } from 'sqlite3';

import { type Row, numberField, stringField } from './row_fields.js';

type SqliteDatabase = Database<Sqlite3Database, Sqlite3Statement>;

/**
 * SQLite-backed withdrawal job store, structured as a write-through cache over an in-memory map.
 *
 * The in-memory map is the live source of truth: it holds full job shapes including the build-time artifacts
 * (`membershipWitness`, `leafId`, `portalCalldata`) the pipeline reads. Those artifacts are NOT persisted — they
 * may contain data that is bound to the state at build time, so a restart must rebuild them rather than reuse
 * a stale one. Only the durable subset needed to re-derive a job is written to SQLite; on load every job with
 * a built status is normalized back to `discovered` so the pipeline rebuilds its artifacts.
 */
export class SqliteWithdrawalJobStore implements WithdrawalJobStore {
  private readonly jobs = new Map<string, WithdrawalJob>();
  private readonly cursors = new Map<number, DiscoveryCursor>();
  private readonly queue = new SerialQueue();
  private readonly log: Logger;

  private constructor(
    private readonly db: SqliteDatabase,
    private readonly portals: Map<string, WithdrawalPortalContext>,
    log?: Logger,
  ) {
    this.log = log ?? createLogger('oxide-relayer:withdrawal-job-store');
  }

  static async create(
    db: SqliteDatabase,
    portals: WithdrawalPortalContext[],
    log?: Logger,
  ): Promise<SqliteWithdrawalJobStore> {
    await ensureSchema(db);
    const byId = new Map(portals.map(p => [portalId(p.l1Portal), p]));
    const store = new SqliteWithdrawalJobStore(db, byId, log);
    await store.load();
    store.queue.start();
    return store;
  }

  private async load(): Promise<void> {
    const jobRows = await this.db.all<Row[]>('SELECT * FROM withdrawal_jobs');
    for (const row of jobRows) {
      const portalIdValue = stringField(row, 'portal_id');
      const portal = this.portals.get(portalIdValue);
      if (!portal) {
        this.log.warn(`Skipping stored withdrawal job ${stringField(row, 'id')}: unknown portal ${portalIdValue}`);
        continue;
      }
      const job = jobFromRow(row, portal);
      this.jobs.set(job.id, job);
    }

    const cursorRows = await this.db.all<Row[]>('SELECT * FROM withdrawal_discovery_cursors');
    for (const row of cursorRows) {
      const cursor = cursorFromRow(row);
      this.cursors.set(cursor.checkpointNumber, cursor);
    }
  }

  getCursor(): Promise<DiscoveryCursor | undefined> {
    return this.queue.put(() => this.latestCursor());
  }

  getCursors(): Promise<DiscoveryCursor[]> {
    return this.queue.put(() => [...this.cursors.values()].sort((a, b) => b.checkpointNumber - a.checkpointNumber));
  }

  addJobs(cursor: DiscoveryCursor, jobs: NewWithdrawalJob[], throwIfExists = false): Promise<void> {
    return this.queue.put(async () => {
      const ids = jobs.map(jobId);
      if (throwIfExists) {
        const existingId = ids.find(id => this.jobs.has(id));
        if (existingId) {
          throw new Error(`Job to be added already exist: ${existingId}`);
        }
        if (ids.length !== new Set(ids).size) {
          throw new Error('Duplicate jobs to be added');
        }
      }

      const updatedAt = Date.now();
      const built = jobs.map(
        (job, i): WithdrawalJob => ({ ...job, id: ids[i], status: 'discovered', updatedAt, retries: 0 }),
      );

      await this.transaction(async () => {
        for (const job of built) {
          await this.persistJob(job);
        }
        await this.persistCursor(cursor);
      });

      for (const job of built) {
        this.jobs.set(job.id, job);
      }
      this.recordCursor(cursor);
    });
  }

  getJobs(query: JobQuery = {}): Promise<WithdrawalJob[]> {
    return this.queue.put(() => {
      const result: WithdrawalJob[] = [];
      for (const job of this.jobs.values()) {
        if (matchesQuery(job, query)) {
          result.push({ ...job });
        }
      }
      return result;
    });
  }

  countJobs(query: JobQuery = {}): Promise<number> {
    return this.queue.put(() => {
      let count = 0;
      for (const job of this.jobs.values()) {
        if (matchesQuery(job, query)) {
          count++;
        }
      }
      return count;
    });
  }

  updateJobs(jobs: WithdrawalJob[], throwIfMissing = false): Promise<void> {
    return this.queue.put(async () => {
      if (throwIfMissing && jobs.some(job => !this.jobs.has(job.id))) {
        throw new Error(`Job to be updated not found: ${jobs.find(job => !this.jobs.has(job.id))?.id}`);
      }

      const updatedAt = Date.now();
      const present = jobs.filter(job => this.jobs.has(job.id)).map(job => ({ ...job, updatedAt }) as WithdrawalJob);
      await this.transaction(async () => {
        for (const job of present) {
          await this.persistJob(job);
        }
      });
      for (const job of present) {
        this.jobs.set(job.id, job);
      }
    });
  }

  deleteJobs(jobs: WithdrawalJob[], throwIfMissing = false): Promise<void> {
    return this.queue.put(async () => {
      if (throwIfMissing && jobs.some(job => !this.jobs.has(job.id))) {
        throw new Error(`Job to be deleted not found: ${jobs.find(job => !this.jobs.has(job.id))?.id}`);
      }

      const present = jobs.filter(job => this.jobs.has(job.id));
      await this.transaction(async () => {
        for (const job of present) {
          await this.db.run('DELETE FROM withdrawal_jobs WHERE id = ?', job.id);
        }
      });
      for (const job of present) {
        this.jobs.delete(job.id);
      }
    });
  }

  pruneJobs(bound: Pick<DiscoveryCursor, 'blockNumber'>): Promise<void> {
    return this.queue.put(async () => {
      const afterBlock = bound.blockNumber;
      await this.transaction(async () => {
        await this.db.run('DELETE FROM withdrawal_jobs WHERE block_number > ?', afterBlock);
        await this.db.run('DELETE FROM withdrawal_discovery_cursors WHERE block_number > ?', afterBlock);
      });

      for (const [id, job] of this.jobs) {
        if (job.tx.blockNumber > afterBlock) {
          this.jobs.delete(id);
        }
      }
      for (const [checkpointNumber, cursor] of this.cursors) {
        if (cursor.blockNumber > afterBlock) {
          this.cursors.delete(checkpointNumber);
        }
      }
    });
  }

  private latestCursor(): DiscoveryCursor | undefined {
    let latest: DiscoveryCursor | undefined;
    for (const cursor of this.cursors.values()) {
      if (latest === undefined || cursor.checkpointNumber > latest.checkpointNumber) {
        latest = cursor;
      }
    }
    return latest;
  }

  // Mirror of the SQLite cursor bound: keep the newest MAX_CURSOR_HISTORY, evicting the oldest checkpoints.
  private recordCursor(cursor: DiscoveryCursor): void {
    this.cursors.set(cursor.checkpointNumber, cursor);
    if (this.cursors.size > MAX_CURSOR_HISTORY) {
      const ordered = [...this.cursors.keys()].sort((a, b) => a - b);
      for (const key of ordered.slice(0, this.cursors.size - MAX_CURSOR_HISTORY)) {
        this.cursors.delete(key);
      }
    }
  }

  private async persistJob(job: WithdrawalJob): Promise<void> {
    const failureReason = job.status === 'failed' ? (job.failureReason ?? null) : null;
    await this.db.run(
      `
        INSERT INTO withdrawal_jobs
          (
            id, portal_id, epoch_number, checkpoint_number, block_number, tx_hash, content,
            l1_recipient, processor_tip, prover_tip, withdrawal_index, message_index_in_tx, message_hash,
            status, retries, failure_reason, updated_at
          )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          message_hash = excluded.message_hash,
          status = excluded.status,
          retries = excluded.retries,
          failure_reason = excluded.failure_reason,
          updated_at = excluded.updated_at
      `,
      job.id,
      portalId(job.portal.l1Portal),
      job.tx.epochNumber,
      job.tx.checkpointNumber,
      job.tx.blockNumber,
      job.tx.txHash.toString(),
      job.message.content.toString(),
      job.message.l1Recipient.toString(),
      job.message.processorTip.toString(),
      job.message.proverTip.toString(),
      job.message.withdrawalIndex,
      job.message.messageIndexInTx,
      job.message.messageHash.toString(),
      job.status,
      job.retries,
      failureReason,
      job.updatedAt,
    );
  }

  private async persistCursor(cursor: DiscoveryCursor): Promise<void> {
    await this.db.run(
      `
        INSERT INTO withdrawal_discovery_cursors (checkpoint_number, block_number, block_hash)
        VALUES (?, ?, ?)
        ON CONFLICT(checkpoint_number) DO UPDATE SET
          block_number = excluded.block_number,
          block_hash = excluded.block_hash
      `,
      cursor.checkpointNumber,
      cursor.blockNumber,
      cursor.blockHash,
    );
    // Bound the history to the newest MAX_CURSOR_HISTORY checkpoints.
    await this.db.run(
      `
        DELETE FROM withdrawal_discovery_cursors
        WHERE checkpoint_number NOT IN (
          SELECT checkpoint_number FROM withdrawal_discovery_cursors
          ORDER BY checkpoint_number DESC LIMIT ?
        )
      `,
      MAX_CURSOR_HISTORY,
    );
  }

  private async transaction(fn: () => Promise<void>): Promise<void> {
    let committed = false;
    await this.db.exec('BEGIN IMMEDIATE');
    try {
      await fn();
      await this.db.exec('COMMIT');
      committed = true;
    } finally {
      if (!committed) {
        await this.db.exec('ROLLBACK').catch(() => undefined);
      }
    }
  }
}

function jobId(job: NewWithdrawalJob): string {
  return `${portalId(job.portal.l1Portal)}:${job.tx.txHash}:${job.message.withdrawalIndex}`;
}

// Rehydrate a durable row into a live job. Built statuses become 'discovered' so the pipeline rebuilds the
// membership witness / portal calldata that were never persisted; 'failed' tombstones survive.
function jobFromRow(row: Row, portal: WithdrawalPortalContext): WithdrawalJob {
  const status = stringField(row, 'status') === 'failed' ? 'failed' : 'discovered';
  const message = {
    content: Fr.fromString(stringField(row, 'content')),
    l1Recipient: EthAddress.fromString(stringField(row, 'l1_recipient')),
    processorTip: BigInt(stringField(row, 'processor_tip')),
    proverTip: BigInt(stringField(row, 'prover_tip')),
    withdrawalIndex: numberField(row, 'withdrawal_index'),
    messageIndexInTx: numberField(row, 'message_index_in_tx'),
    messageHash: Fr.fromString(stringField(row, 'message_hash')),
  };
  const base = {
    id: stringField(row, 'id'),
    portal,
    tx: {
      epochNumber: EpochNumber(numberField(row, 'epoch_number')),
      checkpointNumber: CheckpointNumber(numberField(row, 'checkpoint_number')),
      blockNumber: BlockNumber(numberField(row, 'block_number')),
      txHash: TxHash.fromString(stringField(row, 'tx_hash')),
    },
    updatedAt: numberField(row, 'updated_at'),
    retries: numberField(row, 'retries'),
  };
  if (status === 'failed') {
    return { ...base, status, message, failureReason: stringField(row, 'failure_reason', { optional: true }) };
  }
  return { ...base, status, message };
}

function cursorFromRow(row: Row): DiscoveryCursor {
  return {
    checkpointNumber: CheckpointNumber(numberField(row, 'checkpoint_number')),
    blockNumber: BlockNumber(numberField(row, 'block_number')),
    blockHash: stringField(row, 'block_hash'),
  };
}

/**
 * Create the withdrawal tables. The policy columns existed only while Pool quoted exit subsidy.
 * Copy each old row into the manager-free schema before deleting the legacy table.
 */
async function ensureSchema(db: SqliteDatabase): Promise<void> {
  const columns = await db.all<Row[]>('PRAGMA table_info(withdrawal_jobs)');
  if (columns.length > 0 && !columns.some(col => col.name === 'message_index_in_tx')) {
    // This schema predates stable per-message identities. It cannot preserve jobs safely.
    await db.exec('DROP TABLE IF EXISTS withdrawal_jobs');
  } else if (columns.length > 0 && columns.some(col => col.name === 'operation_selector')) {
    await db.exec('BEGIN IMMEDIATE');
    try {
      await db.exec('ALTER TABLE withdrawal_jobs RENAME TO withdrawal_jobs_with_policy');
      await createWithdrawalJobsTable(db);
      await db.exec(`
        INSERT INTO withdrawal_jobs
          (id, portal_id, epoch_number, checkpoint_number, block_number, tx_hash, content, l1_recipient,
           processor_tip, prover_tip, withdrawal_index, message_index_in_tx, message_hash, status, retries,
           failure_reason, updated_at)
        SELECT id, portal_id, epoch_number, checkpoint_number, block_number, tx_hash, content, l1_recipient,
          processor_tip, prover_tip, withdrawal_index, message_index_in_tx, message_hash, status, retries,
          failure_reason, updated_at
        FROM withdrawal_jobs_with_policy
      `);
      await db.exec('DROP TABLE withdrawal_jobs_with_policy');
      await db.exec('COMMIT');
    } catch (error) {
      await db.exec('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }
  await createWithdrawalJobsTable(db);
  await db.exec(`
    CREATE INDEX IF NOT EXISTS withdrawal_jobs_query_idx
      ON withdrawal_jobs(portal_id, status, block_number);

    CREATE TABLE IF NOT EXISTS withdrawal_discovery_cursors (
      checkpoint_number INTEGER PRIMARY KEY,
      block_number INTEGER NOT NULL,
      block_hash TEXT NOT NULL
    );
  `);
}

async function createWithdrawalJobsTable(db: SqliteDatabase): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS withdrawal_jobs (
      id TEXT PRIMARY KEY,
      portal_id TEXT NOT NULL,
      epoch_number INTEGER NOT NULL,
      checkpoint_number INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      tx_hash TEXT NOT NULL,
      content TEXT NOT NULL,
      l1_recipient TEXT NOT NULL,
      processor_tip TEXT NOT NULL,
      prover_tip TEXT NOT NULL,
      withdrawal_index INTEGER NOT NULL,
      message_index_in_tx INTEGER NOT NULL,
      message_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      retries INTEGER NOT NULL,
      failure_reason TEXT,
      updated_at INTEGER NOT NULL
    );

  `);
}
