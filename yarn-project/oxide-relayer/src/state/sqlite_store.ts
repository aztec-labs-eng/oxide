import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Buffer32 } from '@aztec/foundation/buffer';
import { EthAddress } from '@aztec/foundation/eth-address';

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { type Database, open } from 'sqlite';
import sqlite3Driver, { type Database as Sqlite3Database, type Statement as Sqlite3Statement } from 'sqlite3';

import type {
  DepositJob,
  DepositJobStatus,
  JobStatus,
  L1LogCursor,
  L2LogCursor,
  StateStore,
  TxAttempt,
  TxAttemptStatus,
  WithdrawalJob,
  WithdrawalJobStatus,
} from './types.js';

type SqliteDatabase = Database<Sqlite3Database, Sqlite3Statement>;
type Row = Record<string, unknown>;
type JobTable = 'deposit_jobs' | 'withdrawal_jobs';

/** SQLite implementation of the relayer operational state store. */
export class SqliteStateStore implements StateStore {
  private constructor(private readonly db: SqliteDatabase) {}

  /** Open or create the database file and apply the idempotent schema migration. */
  static async open(filename: string): Promise<SqliteStateStore> {
    await mkdir(path.dirname(path.resolve(filename)), { recursive: true });
    // sqlite3 is a CJS native addon: its exports resolve as ESM named imports only as types, so the
    // runtime driver class comes off the default import.
    // eslint-disable-next-line import-x/no-named-as-default-member
    const db = await open({ filename, driver: sqlite3Driver.Database });
    const store = new SqliteStateStore(db);
    await store.migrate();
    return store;
  }

  async close(): Promise<void> {
    await this.db.close();
  }

  async upsertL1Cursor(cursor: L1LogCursor): Promise<void> {
    await this.upsertCursorRow(
      cursor.source,
      cursor.networkName,
      cursor.address.toString(),
      cursor.blockNumber,
      cursor.lastPolledAt ?? cursor.updatedAt,
    );
  }

  async getL1Cursor(key: Pick<L1LogCursor, 'source' | 'networkName' | 'address'>): Promise<L1LogCursor | undefined> {
    const row = await this.getCursorRow(key.source, key.networkName, key.address.toString());
    return row ? l1CursorFromRow(row) : undefined;
  }

  async upsertL2Cursor(cursor: L2LogCursor): Promise<void> {
    await this.upsertCursorRow(
      cursor.source,
      cursor.networkName,
      cursor.address.toString(),
      cursor.blockNumber,
      cursor.lastPolledAt ?? cursor.updatedAt,
    );
  }

  async getL2Cursor(key: Pick<L2LogCursor, 'source' | 'networkName' | 'address'>): Promise<L2LogCursor | undefined> {
    const row = await this.getCursorRow(key.source, key.networkName, key.address.toString());
    return row ? l2CursorFromRow(row) : undefined;
  }

  /**
   * Shared cursor upsert. The stored block advances only forward, so out-of-order writes cannot rewind a stream, and
   * `updated_at` tracks that advance. `last_polled_at` always takes the write time so it can serve as a watcher
   * heartbeat even when the head has not moved.
   */
  private async upsertCursorRow(
    source: string,
    networkName: string,
    address: string,
    blockNumber: bigint,
    polledAt: Date | undefined,
  ): Promise<void> {
    const ts = iso(polledAt ?? new Date());
    await this.db.run(
      `
        INSERT INTO log_cursors
          (source, network_name, address, block_number, updated_at, last_polled_at)
        VALUES
          (?, ?, ?, ?, ?, ?)
        ON CONFLICT(source, network_name, address) DO UPDATE SET
          block_number = CASE
            WHEN CAST(excluded.block_number AS INTEGER) > CAST(log_cursors.block_number AS INTEGER)
            THEN excluded.block_number
            ELSE log_cursors.block_number
          END,
          updated_at = CASE
            WHEN CAST(excluded.block_number AS INTEGER) > CAST(log_cursors.block_number AS INTEGER)
            THEN excluded.updated_at
            ELSE log_cursors.updated_at
          END,
          last_polled_at = excluded.last_polled_at
      `,
      source,
      networkName,
      address,
      blockNumber.toString(),
      ts,
      ts,
    );
  }

  private async getCursorRow(source: string, networkName: string, address: string): Promise<Row | undefined> {
    return await this.db.get<Row>(
      `
        SELECT source, network_name, address, block_number, updated_at, last_polled_at
        FROM log_cursors
        WHERE source = ? AND network_name = ? AND address = ?
      `,
      source,
      networkName,
      address,
    );
  }

  async upsertDepositJob(job: DepositJob): Promise<void> {
    const now = iso(job.updatedAt ?? new Date());
    const createdAt = iso(job.createdAt ?? new Date());
    await this.db.run(
      `
        INSERT INTO deposit_jobs
          (
            id, sipa_registry, l2_publisher, l2_log_id, resolver, recipient_hash,
            recovery_address, rollup_version, deposit_pool, subsidy_manager,
            deposit_address, token, reward_token, balance, expected_reward, status, created_at, updated_at
          )
        VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          sipa_registry = excluded.sipa_registry,
          l2_publisher = excluded.l2_publisher,
          l2_log_id = excluded.l2_log_id,
          resolver = excluded.resolver,
          recipient_hash = excluded.recipient_hash,
          recovery_address = excluded.recovery_address,
          rollup_version = excluded.rollup_version,
          deposit_pool = excluded.deposit_pool,
          subsidy_manager = excluded.subsidy_manager,
          deposit_address = excluded.deposit_address,
          token = excluded.token,
          reward_token = excluded.reward_token,
          balance = excluded.balance,
          expected_reward = excluded.expected_reward,
          status = CASE
            WHEN deposit_jobs.status IN ('submitted', 'confirmed', 'skipped')
            THEN deposit_jobs.status
            ELSE excluded.status
          END,
          updated_at = excluded.updated_at
      `,
      job.id,
      normalizeAddress(job.sipaRegistry),
      normalizeL2Address(job.l2Publisher),
      job.l2LogId,
      optionalNormalizedAddress(job.resolver),
      normalizeHash(job.recipientHash),
      normalizeAddress(job.recoveryAddress),
      job.rollupVersion.toString(),
      normalizeAddress(job.depositPool),
      normalizeAddress(job.subsidyManager),
      normalizeAddress(job.depositAddress),
      normalizeAddress(job.token),
      optionalNormalizedAddress(job.rewardToken),
      job.balance.toString(),
      job.expectedReward.toString(),
      job.status,
      createdAt,
      now,
    );
  }

  async getDepositJob(id: string): Promise<DepositJob | undefined> {
    const row = await this.db.get<Row>('SELECT * FROM deposit_jobs WHERE id = ?', id);
    return row ? depositJobFromRow(row) : undefined;
  }

  async claimNextDepositJob(
    workerId: string,
    leaseTtlMs: number,
    now: Date = new Date(),
  ): Promise<DepositJob | undefined> {
    const row = await this.claimNextJobRow('deposit_jobs', workerId, leaseTtlMs, now);
    return row ? depositJobFromRow(row) : undefined;
  }

  async releaseDepositJob(id: string, workerId: string): Promise<boolean> {
    return await this.releaseJob('deposit_jobs', id, workerId);
  }

  async updateDepositJobStatus(id: string, status: DepositJobStatus): Promise<boolean> {
    return await this.updateJobStatus('deposit_jobs', id, status);
  }

  async upsertWithdrawalJob(job: WithdrawalJob): Promise<void> {
    const now = iso(job.updatedAt ?? new Date());
    const createdAt = iso(job.createdAt ?? new Date());
    await this.db.run(
      `
        INSERT INTO withdrawal_jobs
          (
            id, withdrawal_tx_hash, withdrawal_index, portal, pool, recipient, amount,
            processor_tip, prover_tip, epoch_number, checkpoint_number, message_leaf_index,
            operation_selector, process_data, expected_reward, status, created_at, updated_at
          )
        VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          withdrawal_tx_hash = excluded.withdrawal_tx_hash,
          withdrawal_index = excluded.withdrawal_index,
          portal = excluded.portal,
          pool = excluded.pool,
          recipient = excluded.recipient,
          amount = excluded.amount,
          processor_tip = excluded.processor_tip,
          prover_tip = excluded.prover_tip,
          epoch_number = excluded.epoch_number,
          checkpoint_number = excluded.checkpoint_number,
          message_leaf_index = excluded.message_leaf_index,
          operation_selector = excluded.operation_selector,
          process_data = excluded.process_data,
          expected_reward = excluded.expected_reward,
          status = CASE
            WHEN withdrawal_jobs.status IN ('submitted', 'confirmed', 'skipped')
            THEN withdrawal_jobs.status
            ELSE excluded.status
          END,
          updated_at = excluded.updated_at
      `,
      job.id,
      normalizeHash(job.withdrawalTxHash),
      job.withdrawalIndex,
      normalizeAddress(job.portal),
      normalizeAddress(job.pool),
      normalizeAddress(job.recipient),
      job.amount.toString(),
      job.processorTip.toString(),
      job.proverTip.toString(),
      job.epochNumber.toString(),
      job.checkpointNumber.toString(),
      job.messageLeafIndex.toString(),
      job.operationSelector,
      job.processData,
      job.expectedReward.toString(),
      job.status,
      createdAt,
      now,
    );
  }

  async getWithdrawalJob(id: string): Promise<WithdrawalJob | undefined> {
    const row = await this.db.get<Row>('SELECT * FROM withdrawal_jobs WHERE id = ?', id);
    return row ? withdrawalJobFromRow(row) : undefined;
  }

  async claimNextWithdrawalJob(
    workerId: string,
    leaseTtlMs: number,
    now: Date = new Date(),
  ): Promise<WithdrawalJob | undefined> {
    const row = await this.claimNextJobRow('withdrawal_jobs', workerId, leaseTtlMs, now);
    return row ? withdrawalJobFromRow(row) : undefined;
  }

  async releaseWithdrawalJob(id: string, workerId: string): Promise<boolean> {
    return await this.releaseJob('withdrawal_jobs', id, workerId);
  }

  async updateWithdrawalJobStatus(id: string, status: WithdrawalJobStatus): Promise<boolean> {
    return await this.updateJobStatus('withdrawal_jobs', id, status);
  }

  async upsertTxAttempt(attempt: TxAttempt): Promise<void> {
    await this.db.run(
      `
        INSERT INTO tx_attempts
          (
            job_kind, job_id, tx_hash, nonce, max_fee_per_gas, max_priority_fee_per_gas,
            submitted_at, status, updated_at
          )
        VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_kind, job_id, tx_hash) DO UPDATE SET
          nonce = excluded.nonce,
          max_fee_per_gas = excluded.max_fee_per_gas,
          max_priority_fee_per_gas = excluded.max_priority_fee_per_gas,
          submitted_at = excluded.submitted_at,
          status = excluded.status,
          updated_at = excluded.updated_at
      `,
      attempt.jobKind,
      attempt.jobId,
      normalizeHash(attempt.txHash),
      attempt.nonce,
      attempt.maxFeePerGas.toString(),
      attempt.maxPriorityFeePerGas.toString(),
      iso(attempt.submittedAt),
      attempt.status,
      iso(attempt.updatedAt ?? new Date()),
    );
  }

  async listTxAttempts(key: Pick<TxAttempt, 'jobKind' | 'jobId'>): Promise<TxAttempt[]> {
    const rows = await this.db.all<Row[]>(
      `
        SELECT *
        FROM tx_attempts
        WHERE job_kind = ? AND job_id = ?
        ORDER BY submitted_at ASC, tx_hash ASC
      `,
      key.jobKind,
      key.jobId,
    );
    return rows.map(txAttemptFromRow);
  }

  private async claimNextJobRow(
    table: JobTable,
    workerId: string,
    leaseTtlMs: number,
    now: Date,
  ): Promise<Row | undefined> {
    const leaseExpiresAt = new Date(now.getTime() + leaseTtlMs);
    return await this.db.get<Row>(
      `
        UPDATE ${table}
        SET leased_by = ?, lease_expires_at = ?, updated_at = ?
        WHERE id = (
          SELECT id
          FROM ${table}
          WHERE status IN ('queued', 'deferred', 'failed')
            AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
          ORDER BY created_at ASC, id ASC
          LIMIT 1
        )
        RETURNING *
      `,
      workerId,
      iso(leaseExpiresAt),
      iso(now),
      iso(now),
    );
  }

  private async releaseJob(table: JobTable, id: string, workerId: string): Promise<boolean> {
    const result = await this.db.run(
      `
        UPDATE ${table}
        SET leased_by = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND leased_by = ?
      `,
      iso(new Date()),
      id,
      workerId,
    );
    return (result.changes ?? 0) > 0;
  }

  private async updateJobStatus(table: JobTable, id: string, status: JobStatus): Promise<boolean> {
    const result = await this.db.run(
      `
        UPDATE ${table}
        SET status = ?, updated_at = ?
        WHERE id = ?
      `,
      status,
      iso(new Date()),
      id,
    );
    return (result.changes ?? 0) > 0;
  }

  private async migrate(): Promise<void> {
    await this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS log_cursors (
        source TEXT NOT NULL,
        network_name TEXT NOT NULL,
        address TEXT NOT NULL,
        block_number TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_polled_at TEXT NOT NULL,
        PRIMARY KEY (source, network_name, address)
      );

      CREATE TABLE IF NOT EXISTS deposit_jobs (
        id TEXT PRIMARY KEY,
        sipa_registry TEXT NOT NULL,
        l2_publisher TEXT NOT NULL,
        l2_log_id TEXT NOT NULL,
        resolver TEXT,
        recipient_hash TEXT NOT NULL,
        recovery_address TEXT NOT NULL,
        rollup_version TEXT NOT NULL,
        deposit_pool TEXT NOT NULL,
        subsidy_manager TEXT NOT NULL,
        deposit_address TEXT NOT NULL,
        token TEXT NOT NULL,
        reward_token TEXT,
        balance TEXT NOT NULL,
        expected_reward TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'deferred', 'submitted', 'confirmed', 'skipped', 'failed')),
        leased_by TEXT,
        lease_expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS deposit_jobs_work_idx
        ON deposit_jobs(status, lease_expires_at, created_at);

      CREATE TABLE IF NOT EXISTS withdrawal_jobs (
        id TEXT PRIMARY KEY,
        withdrawal_tx_hash TEXT NOT NULL,
        withdrawal_index INTEGER NOT NULL,
        portal TEXT NOT NULL,
        pool TEXT NOT NULL,
        recipient TEXT NOT NULL,
        amount TEXT NOT NULL,
        processor_tip TEXT NOT NULL,
        prover_tip TEXT NOT NULL,
        epoch_number TEXT NOT NULL,
        checkpoint_number TEXT NOT NULL,
        message_leaf_index TEXT NOT NULL,
        operation_selector TEXT NOT NULL CHECK (operation_selector IN ('withdraw', 'refundWithdrawal')),
        process_data TEXT NOT NULL,
        expected_reward TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'deferred', 'submitted', 'confirmed', 'skipped', 'failed')),
        leased_by TEXT,
        lease_expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS withdrawal_jobs_work_idx
        ON withdrawal_jobs(status, lease_expires_at, created_at);

      CREATE TABLE IF NOT EXISTS tx_attempts (
        job_kind TEXT NOT NULL CHECK (job_kind IN ('deposit', 'withdrawal')),
        job_id TEXT NOT NULL,
        tx_hash TEXT NOT NULL,
        nonce INTEGER NOT NULL,
        max_fee_per_gas TEXT NOT NULL,
        max_priority_fee_per_gas TEXT NOT NULL,
        submitted_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'replaced', 'reverted', 'dropped')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (job_kind, job_id, tx_hash)
      );

      CREATE INDEX IF NOT EXISTS tx_attempts_job_idx
        ON tx_attempts(job_kind, job_id, submitted_at);
    `);
  }
}

/** Convenience factory used by the runner and tests. */
export function openSqliteStateStore(filename: string): Promise<SqliteStateStore> {
  return SqliteStateStore.open(filename);
}

function l1CursorFromRow(row: Row): L1LogCursor {
  return {
    source: stringField(row, 'source'),
    networkName: stringField(row, 'network_name'),
    address: EthAddress.fromString(stringField(row, 'address')),
    blockNumber: BigInt(stringField(row, 'block_number')),
    updatedAt: dateField(row, 'updated_at'),
    lastPolledAt: dateField(row, 'last_polled_at'),
  };
}

function l2CursorFromRow(row: Row): L2LogCursor {
  return {
    source: stringField(row, 'source'),
    networkName: stringField(row, 'network_name'),
    address: AztecAddress.fromString(stringField(row, 'address')),
    blockNumber: BigInt(stringField(row, 'block_number')),
    updatedAt: dateField(row, 'updated_at'),
    lastPolledAt: dateField(row, 'last_polled_at'),
  };
}

function depositJobFromRow(row: Row): DepositJob {
  return {
    id: stringField(row, 'id'),
    sipaRegistry: stringField(row, 'sipa_registry'),
    l2Publisher: stringField(row, 'l2_publisher'),
    l2LogId: stringField(row, 'l2_log_id'),
    resolver: optionalStringField(row, 'resolver'),
    recipientHash: stringField(row, 'recipient_hash'),
    recoveryAddress: stringField(row, 'recovery_address'),
    rollupVersion: BigInt(stringField(row, 'rollup_version')),
    depositPool: stringField(row, 'deposit_pool'),
    subsidyManager: stringField(row, 'subsidy_manager'),
    depositAddress: stringField(row, 'deposit_address'),
    token: stringField(row, 'token'),
    rewardToken: optionalStringField(row, 'reward_token'),
    balance: BigInt(stringField(row, 'balance')),
    expectedReward: BigInt(stringField(row, 'expected_reward')),
    status: stringField(row, 'status') as DepositJobStatus,
    createdAt: dateField(row, 'created_at'),
    updatedAt: dateField(row, 'updated_at'),
    leasedBy: optionalStringField(row, 'leased_by'),
    leaseExpiresAt: optionalDateField(row, 'lease_expires_at'),
  };
}

function withdrawalJobFromRow(row: Row): WithdrawalJob {
  return {
    id: stringField(row, 'id'),
    withdrawalTxHash: stringField(row, 'withdrawal_tx_hash'),
    withdrawalIndex: numberField(row, 'withdrawal_index'),
    portal: stringField(row, 'portal'),
    pool: stringField(row, 'pool'),
    recipient: stringField(row, 'recipient'),
    amount: BigInt(stringField(row, 'amount')),
    processorTip: BigInt(stringField(row, 'processor_tip')),
    proverTip: BigInt(stringField(row, 'prover_tip')),
    epochNumber: BigInt(stringField(row, 'epoch_number')),
    checkpointNumber: BigInt(stringField(row, 'checkpoint_number')),
    messageLeafIndex: BigInt(stringField(row, 'message_leaf_index')),
    operationSelector: stringField(row, 'operation_selector') as WithdrawalJob['operationSelector'],
    processData: stringField(row, 'process_data'),
    expectedReward: BigInt(stringField(row, 'expected_reward')),
    status: stringField(row, 'status') as WithdrawalJobStatus,
    createdAt: dateField(row, 'created_at'),
    updatedAt: dateField(row, 'updated_at'),
    leasedBy: optionalStringField(row, 'leased_by'),
    leaseExpiresAt: optionalDateField(row, 'lease_expires_at'),
  };
}

function txAttemptFromRow(row: Row): TxAttempt {
  return {
    jobKind: stringField(row, 'job_kind') as TxAttempt['jobKind'],
    jobId: stringField(row, 'job_id'),
    txHash: stringField(row, 'tx_hash'),
    nonce: numberField(row, 'nonce'),
    maxFeePerGas: BigInt(stringField(row, 'max_fee_per_gas')),
    maxPriorityFeePerGas: BigInt(stringField(row, 'max_priority_fee_per_gas')),
    submittedAt: dateField(row, 'submitted_at'),
    status: stringField(row, 'status') as TxAttemptStatus,
    updatedAt: dateField(row, 'updated_at'),
  };
}

function normalizeAddress(value: string): string {
  return EthAddress.fromString(value).toString();
}

function optionalNormalizedAddress(value: string | undefined): string | null {
  return value === undefined ? null : normalizeAddress(value);
}

function normalizeL2Address(value: string): string {
  return AztecAddress.fromString(value).toString();
}

function normalizeHash(value: string): string {
  return Buffer32.fromString(value).toString();
}

function iso(value: Date): string {
  return value.toISOString();
}

function stringField(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== 'string') {
    throw new Error(`sqlite row field ${key} is not a string.`);
  }
  return value;
}

function optionalStringField(row: Row, key: string): string | undefined {
  const value = row[key];
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`sqlite row field ${key} is not a string.`);
  }
  return value;
}

function numberField(row: Row, key: string): number {
  const value = row[key];
  if (typeof value !== 'number') {
    throw new Error(`sqlite row field ${key} is not a number.`);
  }
  return value;
}

function dateField(row: Row, key: string): Date {
  return new Date(stringField(row, key));
}

function optionalDateField(row: Row, key: string): Date | undefined {
  const value = optionalStringField(row, key);
  return value ? new Date(value) : undefined;
}
