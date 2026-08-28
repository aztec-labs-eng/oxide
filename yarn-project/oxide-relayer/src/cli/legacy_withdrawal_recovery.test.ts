import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { open } from 'sqlite';
import sqlite3Driver from 'sqlite3';

import { formatLegacyWithdrawals, readLegacyWithdrawals } from './legacy_withdrawal_recovery.js';

// sqlite3 exposes these values through its CommonJS default export at runtime.
// eslint-disable-next-line import-x/no-named-as-default-member
const { Database: SqliteDatabaseDriver, OPEN_READONLY: SQLITE_OPEN_READONLY } = sqlite3Driver;

describe('legacy withdrawal recovery', () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory) {
      await rm(directory, { recursive: true });
      directory = undefined;
    }
  });

  async function database() {
    directory = await mkdtemp(path.join(tmpdir(), 'oxide-legacy-withdrawals-'));
    const filename = path.join(directory, 'state.sqlite3');
    const db = await open({ filename, driver: SqliteDatabaseDriver });
    return { db, filename };
  }

  it('returns no records when the legacy table is absent', async () => {
    const { db, filename } = await database();
    await db.close();

    await expect(readLegacyWithdrawals(filename)).resolves.toEqual([]);
  });

  it('exports stable sorted records without changing the table', async () => {
    const { db, filename } = await database();
    await db.exec(`
      CREATE TABLE withdrawal_jobs_legacy_v1 (
        portal_id TEXT, tx_hash TEXT, withdrawal_index INTEGER, epoch_number INTEGER,
        checkpoint_number INTEGER, status TEXT, retries INTEGER, failure_reason TEXT
      );
      INSERT INTO withdrawal_jobs_legacy_v1 VALUES
        ('portal-b', '0x02', 1, 2, 3, 'failed', 4, 'reason'),
        ('portal-a', '0x01', 0, 1, 2, 'proven', 0, NULL);
    `);
    await db.close();

    const records = await readLegacyWithdrawals(filename);

    expect(records.map(record => record.portal_id)).toEqual(['portal-a', 'portal-b']);
    expect(JSON.parse(formatLegacyWithdrawals(records, 'json'))).toEqual(records);
    const check = await open({ filename, driver: SqliteDatabaseDriver, mode: SQLITE_OPEN_READONLY });
    expect((await check.get<{ count: number }>('SELECT COUNT(*) AS count FROM withdrawal_jobs_legacy_v1'))?.count).toBe(
      2,
    );
    await check.close();
  });

  it('rejects an unexpected legacy schema', async () => {
    const { db, filename } = await database();
    await db.exec('CREATE TABLE withdrawal_jobs_legacy_v1 (portal_id TEXT)');
    await db.close();

    await expect(readLegacyWithdrawals(filename)).rejects.toThrow(/Missing columns/);
  });
});
