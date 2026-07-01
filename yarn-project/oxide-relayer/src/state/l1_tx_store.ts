import type { IL1TxStore, L1BlobInputs, L1TxState } from '@aztec/ethereum/l1-tx-utils';

import type { Database } from 'sqlite';
import type { Database as Sqlite3Database, Statement as Sqlite3Statement } from 'sqlite3';

import { type Row, numberField, stringField } from './row_fields.js';

type SqliteDatabase = Database<Sqlite3Database, Sqlite3Statement>;

/**
 * SQLite-backed L1TxUtils store.
 */
export class SqliteL1TxStore implements IL1TxStore {
  constructor(private readonly db: SqliteDatabase) {}

  async consumeNextStateId(account: string): Promise<number> {
    const key = account.toLowerCase();
    let nextId = 0;
    await this.db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      const row = await this.db.get<Row>('SELECT next_id FROM l1_tx_state_seq WHERE account = ?', key);
      nextId = row ? numberField(row, 'next_id') : 0;
      await this.db.run(
        `INSERT INTO l1_tx_state_seq (account, next_id) VALUES (?, ?)
         ON CONFLICT(account) DO UPDATE SET next_id = excluded.next_id`,
        key,
        nextId + 1,
      );
      await this.db.exec('COMMIT');
      committed = true;
    } finally {
      if (!committed) {
        await this.db.exec('ROLLBACK').catch(() => undefined);
      }
    }
    return nextId;
  }

  async saveState(account: string, state: L1TxState): Promise<L1TxState> {
    const key = account.toLowerCase();
    await this.db.run(
      `INSERT INTO l1_tx_states (account, id, status, nonce, state_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account, id) DO UPDATE SET
         status = excluded.status,
         nonce = excluded.nonce,
         state_json = excluded.state_json`,
      key,
      state.id,
      state.status,
      state.nonce,
      serializeState(state),
    );
    return state;
  }

  // Relayer doesn't sends blob transactions, making this a no-op.
  saveBlobs(_account: string, _stateId: number, _blobInputs: L1BlobInputs | undefined): Promise<void> {
    return Promise.resolve();
  }

  async loadStates(account: string): Promise<L1TxState[]> {
    const rows = await this.db.all<Row[]>(
      'SELECT state_json FROM l1_tx_states WHERE account = ? ORDER BY id ASC',
      account.toLowerCase(),
    );
    return rows.map(row => deserializeState(stringField(row, 'state_json')));
  }

  async loadState(account: string, stateId: number): Promise<L1TxState | undefined> {
    const row = await this.db.get<Row>(
      'SELECT state_json FROM l1_tx_states WHERE account = ? AND id = ?',
      account.toLowerCase(),
      stateId,
    );
    return row ? deserializeState(stringField(row, 'state_json')) : undefined;
  }

  async deleteState(account: string, ...stateId: number[]): Promise<void> {
    if (stateId.length === 0) {
      return;
    }
    const placeholders = stateId.map(() => '?').join(', ');
    await this.db.run(
      `DELETE FROM l1_tx_states WHERE account = ? AND id IN (${placeholders})`,
      account.toLowerCase(),
      ...stateId,
    );
  }

  async clearStates(account: string): Promise<void> {
    await this.db.run('DELETE FROM l1_tx_states WHERE account = ?', account.toLowerCase());
  }

  async getAllAccounts(): Promise<string[]> {
    const rows = await this.db.all<Row[]>('SELECT DISTINCT account FROM l1_tx_states');
    return rows.map(row => stringField(row, 'account'));
  }

  // Making this a no-op since SqliteStateStore owns the underlying connection.
  close(): Promise<void> {
    return Promise.resolve();
  }
}

const encodeBigintAndDateJsonTags = function (this: Record<string, unknown>, key: string, value: unknown): unknown {
  const raw = key === '' ? value : this[key];
  if (typeof raw === 'bigint') {
    return { $bigint: raw.toString() };
  }
  if (raw instanceof Date) {
    return { $date: raw.toISOString() };
  }
  return value;
};

function decodeBigintAndDateJsonTags(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === 'object') {
    const tagged = value as Record<string, unknown>;
    if (typeof tagged.$bigint === 'string' && Object.keys(tagged).length === 1) {
      return BigInt(tagged.$bigint);
    }
    if (typeof tagged.$date === 'string' && Object.keys(tagged).length === 1) {
      return new Date(tagged.$date);
    }
  }
  return value;
}

function serializeState(state: L1TxState): string {
  // Drop properties we're not interested in.
  const { request, blobInputs: _blobInputs, ...rest } = state;
  const { abi: _abi, ...requestWithoutAbi } = request;
  return JSON.stringify({ ...rest, request: requestWithoutAbi }, encodeBigintAndDateJsonTags);
}

function deserializeState(json: string): L1TxState {
  const parsed = JSON.parse(json, decodeBigintAndDateJsonTags) as Omit<L1TxState, 'blobInputs'>;
  return { ...parsed, blobInputs: undefined };
}
