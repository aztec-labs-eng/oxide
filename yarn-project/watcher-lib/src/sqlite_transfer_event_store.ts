import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { type Database, open } from 'sqlite';
import sqlite3Driver, { type Database as Sqlite3Database, type Statement as Sqlite3Statement } from 'sqlite3';
import type { Address } from 'viem';

import type { TransferEvent, TransferEventStore } from './transfer_event_store.js';

type SqliteDatabase = Database<Sqlite3Database, Sqlite3Statement>;
type Row = Record<string, unknown>;

/**
 * SQLite caps a query at 32766 bound parameters (`SQLITE_MAX_VARIABLE_NUMBER`). `findRecipients` binds one parameter
 * per candidate, so a large candidate set is chunked well under that limit rather than left to fail once it's crossed.
 */
export const MAX_CANDIDATES_PER_QUERY = 500;

/** SQLite implementation of {@link TransferEventStore}. */
export class SqliteTransferEventStore implements TransferEventStore {
  private constructor(private readonly db: SqliteDatabase) {}

  static async open(filename: string): Promise<SqliteTransferEventStore> {
    await mkdir(path.dirname(path.resolve(filename)), { recursive: true });
    // sqlite3 is a CJS native addon: its exports resolve as ESM named imports only as types, so the
    // runtime driver class comes off the default import.
    // eslint-disable-next-line import-x/no-named-as-default-member
    const db = await open({ filename, driver: sqlite3Driver.Database });
    await db.exec('PRAGMA busy_timeout = 5000');
    const store = new SqliteTransferEventStore(db);
    await store.migrate();
    return store;
  }

  private async migrate(): Promise<void> {
    await this.db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS l1_transfer_events (
        tx_hash TEXT NOT NULL,
        log_index INTEGER NOT NULL,
        token TEXT NOT NULL,
        recipient TEXT NOT NULL,
        value TEXT NOT NULL,
        block_number TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        PRIMARY KEY (tx_hash, log_index)
      );

      CREATE INDEX IF NOT EXISTS l1_transfer_events_recipient_idx
        ON l1_transfer_events(recipient, token);

      CREATE INDEX IF NOT EXISTS l1_transfer_events_block_idx
        ON l1_transfer_events(block_number);
    `);
  }

  async insert(events: TransferEvent[]): Promise<void> {
    const observedAt = new Date().toISOString();
    for (const event of events) {
      await this.db.run(
        `
          INSERT INTO l1_transfer_events
            (tx_hash, log_index, token, recipient, value, block_number, observed_at)
          VALUES
            (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tx_hash, log_index) DO NOTHING
        `,
        event.txHash.toLowerCase(),
        event.logIndex,
        event.token.toLowerCase(),
        event.recipient.toLowerCase(),
        event.value.toString(),
        event.block.toString(),
        observedAt,
      );
    }
  }

  async findRecipients(tokens: Address[], candidates: Address[]): Promise<Address[]> {
    if (tokens.length === 0 || candidates.length === 0) {
      return [];
    }
    const loweredTokens = tokens.map(t => t.toLowerCase());
    const tokenPlaceholders = tokens.map(() => '?').join(', ');
    const matched = new Set<Address>();
    for (let i = 0; i < candidates.length; i += MAX_CANDIDATES_PER_QUERY) {
      const chunk = candidates.slice(i, i + MAX_CANDIDATES_PER_QUERY);
      const candidatePlaceholders = chunk.map(() => '?').join(', ');
      const rows = await this.db.all<Row[]>(
        `
          SELECT DISTINCT recipient
          FROM l1_transfer_events
          WHERE token IN (${tokenPlaceholders}) AND recipient IN (${candidatePlaceholders})
        `,
        ...loweredTokens,
        ...chunk.map(c => c.toLowerCase()),
      );
      rows.forEach(row => matched.add(row.recipient as Address));
    }
    return [...matched];
  }

  async deleteFromBlock(block: bigint): Promise<void> {
    await this.db.run(
      'DELETE FROM l1_transfer_events WHERE CAST(block_number AS INTEGER) >= CAST(? AS INTEGER)',
      block.toString(),
    );
  }

  async pruneObservedBefore(cutoff: Date): Promise<number> {
    const result = await this.db.run('DELETE FROM l1_transfer_events WHERE observed_at < ?', cutoff.toISOString());
    return result.changes ?? 0;
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}
