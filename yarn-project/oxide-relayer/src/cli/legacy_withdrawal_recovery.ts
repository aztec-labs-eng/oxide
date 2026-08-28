import { open } from 'sqlite';
import sqlite3Driver from 'sqlite3';

export interface LegacyWithdrawalRecord {
  portal_id: string;
  tx_hash: string;
  withdrawal_index: number;
  epoch_number: number;
  checkpoint_number: number;
  status: string;
  retries: number;
  failure_reason: string | null;
}

const REQUIRED_COLUMNS = [
  'portal_id',
  'tx_hash',
  'withdrawal_index',
  'epoch_number',
  'checkpoint_number',
  'status',
  'retries',
  'failure_reason',
] as const;

// sqlite3 exposes these values through its CommonJS default export at runtime.
// eslint-disable-next-line import-x/no-named-as-default-member
const { Database: SqliteDatabaseDriver, OPEN_READONLY: SQLITE_OPEN_READONLY } = sqlite3Driver;

/** Read the quarantined legacy jobs without opening or changing the live state store. */
export async function readLegacyWithdrawals(sqlitePath: string): Promise<LegacyWithdrawalRecord[]> {
  const db = await open({ filename: sqlitePath, driver: SqliteDatabaseDriver, mode: SQLITE_OPEN_READONLY });
  try {
    const table = await db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'withdrawal_jobs_legacy_v1'",
    );
    if (!table) {
      return [];
    }
    const columns = await db.all<Array<{ name: string }>>('PRAGMA table_info(withdrawal_jobs_legacy_v1)');
    const names = new Set(columns.map(column => column.name));
    const missing = REQUIRED_COLUMNS.filter(column => !names.has(column));
    if (missing.length > 0) {
      throw new Error(`Unexpected withdrawal_jobs_legacy_v1 schema. Missing columns: ${missing.join(', ')}.`);
    }
    return await db.all<LegacyWithdrawalRecord[]>(`
      SELECT portal_id, tx_hash, withdrawal_index, epoch_number, checkpoint_number,
             status, retries, failure_reason
      FROM withdrawal_jobs_legacy_v1
      ORDER BY portal_id, tx_hash, withdrawal_index
    `);
  } finally {
    await db.close();
  }
}

/** Format legacy jobs for operator review. */
export function formatLegacyWithdrawals(records: LegacyWithdrawalRecord[], format: string): string {
  if (format === 'json') {
    return JSON.stringify(records, null, 2);
  }
  if (format === 'tsv') {
    const header = REQUIRED_COLUMNS.join('\t');
    const rows = records.map(record => REQUIRED_COLUMNS.map(column => record[column] ?? '').join('\t'));
    return [header, ...rows].join('\n');
  }
  throw new Error(`Unsupported legacy withdrawal format '${format}'. Expected json or tsv.`);
}

/** Export quarantined legacy jobs to standard output. */
export async function exportLegacyWithdrawals(sqlitePath: string, format: string): Promise<void> {
  console.log(formatLegacyWithdrawals(await readLegacyWithdrawals(sqlitePath), format));
}
