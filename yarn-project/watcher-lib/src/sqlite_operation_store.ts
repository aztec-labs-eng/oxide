import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { type Database, open } from 'sqlite';
import sqlite3Driver, { type Database as Sqlite3Database, type Statement as Sqlite3Statement } from 'sqlite3';

type SqliteDatabase = Database<Sqlite3Database, Sqlite3Statement>;
type Row = Record<string, unknown>;

/**
 * What a monitored L1 operation settles into on L1:
 * - `withdrawal`: the L1 Outbox consumes the withdrawal message (`MessageConsumed` with the message hash).
 * - `swap`: the swap escrow factory executes the escrow, or the escrow is recovered.
 * - `unverified`: the operation payload or its withdrawal message could not be read, so it cannot be tracked.
 */
export type MonitoredOperationKind = 'withdrawal' | 'swap' | 'unverified';

/** One L1 operation that a Broadcaster published on L2, recorded when the monitor first read it. */
export interface MonitoredOperation {
  operationId: string;
  kind: MonitoredOperationKind;
  portal: string;
  l2TxHash: string;
  /** Unix seconds when the monitor first read the operation. */
  firstSeenAt: number;
  /** The L1 head block when the monitor first read the operation. Settlement cannot happen before it. */
  firstSeenBlock: number;
  /** Withdrawal: the L2-to-L1 message hash. */
  messageHash?: string;
  /** Swap: the escrow address and the factory that executes it. */
  escrow?: string;
  factory?: string;
}

/** Persists monitored L1 operations and one L2 block cursor per broadcaster, so a restart loses neither. */
export class SqliteOperationStore {
  private constructor(private readonly db: SqliteDatabase) {}

  static async open(filename: string): Promise<SqliteOperationStore> {
    await mkdir(path.dirname(path.resolve(filename)), { recursive: true });
    // sqlite3 is a CJS native addon: its exports resolve as ESM named imports only as types, so the
    // runtime driver class comes off the default import.
    // eslint-disable-next-line import-x/no-named-as-default-member
    const db = await open({ filename, driver: sqlite3Driver.Database });
    await db.exec('PRAGMA busy_timeout = 5000');
    await db.exec('PRAGMA journal_mode = WAL');
    await db.exec(`
      CREATE TABLE IF NOT EXISTS monitored_operations (
        operation_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        portal TEXT NOT NULL,
        l2_tx_hash TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        first_seen_block INTEGER NOT NULL,
        message_hash TEXT,
        escrow TEXT,
        factory TEXT,
        settled_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS monitored_operations_open_idx ON monitored_operations(settled_at);

      CREATE TABLE IF NOT EXISTS monitor_cursors (
        broadcaster TEXT PRIMARY KEY,
        block_number INTEGER NOT NULL
      );
    `);
    return new SqliteOperationStore(db);
  }

  async getCursor(broadcaster: string): Promise<number | undefined> {
    const row = await this.db.get<Row>(
      'SELECT block_number FROM monitor_cursors WHERE broadcaster = ?',
      broadcaster.toLowerCase(),
    );
    return row === undefined ? undefined : Number(row.block_number);
  }

  async setCursor(broadcaster: string, blockNumber: number): Promise<void> {
    await this.db.run(
      `INSERT INTO monitor_cursors (broadcaster, block_number) VALUES (?, ?)
       ON CONFLICT (broadcaster) DO UPDATE SET block_number = excluded.block_number`,
      broadcaster.toLowerCase(),
      blockNumber,
    );
  }

  /** Idempotent: a known operation keeps its first-seen time and settlement. */
  async insert(operations: MonitoredOperation[]): Promise<void> {
    for (const operation of operations) {
      await this.db.run(
        `INSERT OR IGNORE INTO monitored_operations
           (operation_id, kind, portal, l2_tx_hash, first_seen_at, first_seen_block, message_hash, escrow, factory)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        operation.operationId,
        operation.kind,
        operation.portal,
        operation.l2TxHash,
        operation.firstSeenAt,
        operation.firstSeenBlock,
        operation.messageHash ?? null,
        operation.escrow ?? null,
        operation.factory ?? null,
      );
    }
  }

  async listOpen(): Promise<MonitoredOperation[]> {
    const rows = await this.db.all<Row[]>('SELECT * FROM monitored_operations WHERE settled_at IS NULL');
    return rows.map(row => ({
      operationId: String(row.operation_id),
      kind: String(row.kind) as MonitoredOperationKind,
      portal: String(row.portal),
      l2TxHash: String(row.l2_tx_hash),
      firstSeenAt: Number(row.first_seen_at),
      firstSeenBlock: Number(row.first_seen_block),
      ...(typeof row.message_hash === 'string' ? { messageHash: row.message_hash } : {}),
      ...(typeof row.escrow === 'string' ? { escrow: row.escrow } : {}),
      ...(typeof row.factory === 'string' ? { factory: row.factory } : {}),
    }));
  }

  async markSettled(operationId: string, settledAt: number): Promise<void> {
    await this.db.run('UPDATE monitored_operations SET settled_at = ? WHERE operation_id = ?', settledAt, operationId);
  }

  /** Drops settled operations older than `before` (Unix seconds). Open operations are never dropped. */
  async pruneSettledBefore(before: number): Promise<number> {
    const result = await this.db.run('DELETE FROM monitored_operations WHERE settled_at < ?', before);
    return result.changes ?? 0;
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}
