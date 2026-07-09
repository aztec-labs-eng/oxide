import { AztecAddress } from '@aztec/aztec.js/addresses';
import type { L1BlobInputs, L1TxState } from '@aztec/ethereum/l1-tx-utils';
import { Buffer32 } from '@aztec/foundation/buffer';
import { EthAddress } from '@aztec/foundation/eth-address';

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { type Database, open } from 'sqlite';
import sqlite3Driver, { type Database as Sqlite3Database, type Statement as Sqlite3Statement } from 'sqlite3';
import type { Hex } from 'viem';

import { type Row, bigintField, dateField, numberField, stringField } from './row_fields.js';
import { PENDING_SIPA_SWEEP_REASONS, SIPA_SWEEP_TRIGGER_SOURCES } from './types.js';
import type {
  DepositTxLink,
  DepositTxLinkTarget,
  KnownSIPA,
  L1LogCursor,
  L2LogCursor,
  LogCursorSource,
  PendingSIPASweep,
  PendingSIPASweepFilter,
  PendingSIPASweepRetry,
  PendingSIPASweepTarget,
  RelayerDeployment,
  SIPASweepTrigger,
  StateStore,
  UpsertPendingSIPASweepOptions,
  WithdrawalJob,
  WithdrawalJobStatus,
} from './types.js';

type SqliteDatabase = Database<Sqlite3Database, Sqlite3Statement>;

/** SQLite implementation of the relayer operational state store. */
export class SqliteStateStore implements StateStore {
  private constructor(private readonly db: SqliteDatabase) {}

  static async open(filename: string, deployment: RelayerDeployment): Promise<SqliteStateStore> {
    await mkdir(path.dirname(path.resolve(filename)), { recursive: true });
    // sqlite3 is a CJS native addon: its exports resolve as ESM named imports only as types, so the
    // runtime driver class comes off the default import.
    // eslint-disable-next-line import-x/no-named-as-default-member
    const db = await open({ filename, driver: sqlite3Driver.Database });
    const store = new SqliteStateStore(db);
    await store.migrate();
    await store.ensureDeployment(deployment);
    return store;
  }

  async close(): Promise<void> {
    await this.db.close();
  }

  async consumeNextStateId(account: string): Promise<number> {
    const row = await this.db.get<Row>(
      `INSERT INTO l1_tx_state_seq (account, next_id) VALUES (?, 1)
       ON CONFLICT(account) DO UPDATE SET next_id = next_id + 1
       RETURNING next_id - 1 AS id`,
      account.toLowerCase(),
    );
    return numberField(row!, 'id');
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

  // The relayer never sends blob transactions.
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

  private async ensureDeployment(deployment: RelayerDeployment): Promise<void> {
    const entries = relayerDeploymentEntries(deployment);
    let committed = false;
    await this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = await this.db.all<Row[]>('SELECT name, value FROM relayer_deployment');
      const existing = new Map(rows.map(row => [stringField(row, 'name'), stringField(row, 'value')]));
      assertDeploymentMatches(entries, existing);
      await populateMissingDeploymentKeys(this.db, entries, existing);
      await this.db.exec('COMMIT');
      committed = true;
    } finally {
      if (!committed) {
        await this.db.exec('ROLLBACK').catch(() => undefined);
      }
    }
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
      cursor.logOffset,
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
    logOffset?: bigint,
  ): Promise<void> {
    const ts = iso(polledAt ?? new Date());
    await this.db.run(
      `
        INSERT INTO log_cursors
          (source, network_name, address, block_number, log_offset, updated_at, last_polled_at)
        VALUES
          (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source, network_name, address) DO UPDATE SET
          block_number = CASE
            WHEN CAST(excluded.block_number AS INTEGER) > CAST(log_cursors.block_number AS INTEGER)
            THEN excluded.block_number
            ELSE log_cursors.block_number
          END,
          log_offset = CASE
            WHEN CAST(excluded.block_number AS INTEGER) > CAST(log_cursors.block_number AS INTEGER)
            THEN excluded.log_offset
            ELSE log_cursors.log_offset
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
      logOffset?.toString() ?? null,
      ts,
      ts,
    );
  }

  private async getCursorRow(source: string, networkName: string, address: string): Promise<Row | undefined> {
    return await this.db.get<Row>(
      `
        SELECT source, network_name, address, block_number, log_offset, updated_at, last_polled_at
        FROM log_cursors
        WHERE source = ? AND network_name = ? AND address = ?
      `,
      source,
      networkName,
      address,
    );
  }

  async upsertKnownSIPA(sipa: KnownSIPA): Promise<void> {
    const now = iso(sipa.updatedAt ?? new Date());
    const createdAt = iso(sipa.createdAt ?? new Date());
    await this.db.run(
      `
        INSERT INTO known_sipas
          (
            sipa, registry, sipa_broadcaster, l2_log_id, resolver, recipient_hash,
            recovery_address, rollup_version, deposit_pool, deposit_fee_store, created_at, updated_at
          )
        VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sipa) DO UPDATE SET
          registry = excluded.registry,
          sipa_broadcaster = excluded.sipa_broadcaster,
          l2_log_id = excluded.l2_log_id,
          resolver = excluded.resolver,
          recipient_hash = excluded.recipient_hash,
          recovery_address = excluded.recovery_address,
          rollup_version = excluded.rollup_version,
          deposit_pool = excluded.deposit_pool,
          deposit_fee_store = excluded.deposit_fee_store,
          updated_at = excluded.updated_at
      `,
      normalizeAddress(sipa.sipa),
      normalizeAddress(sipa.registry),
      normalizeL2Address(sipa.sipaBroadcaster),
      sipa.l2LogId,
      normalizeAddress(sipa.resolver),
      normalizeHash(sipa.recipientHash),
      normalizeAddress(sipa.recoveryAddress),
      sipa.rollupVersion.toString(),
      normalizeAddress(sipa.depositPool),
      normalizeAddress(sipa.depositFeeStore),
      createdAt,
      now,
    );
  }

  async getKnownSIPA(sipa: EthAddress): Promise<KnownSIPA | undefined> {
    const row = await this.db.get<Row>('SELECT * FROM known_sipas WHERE sipa = ?', normalizeAddress(sipa));
    return row ? knownSIPAFromRow(row) : undefined;
  }

  async listKnownSIPAs(): Promise<KnownSIPA[]> {
    const rows = await this.db.all<Row[]>('SELECT * FROM known_sipas ORDER BY created_at ASC, sipa ASC');
    return rows.map(knownSIPAFromRow);
  }

  /**
   * Idempotent target insert. Balance bootstraps preserve an existing retry backoff, while transfer triggers can wake a
   * backed-off target by clearing `next_check_at` and `last_reason`.
   */
  async upsertPendingSIPASweep(sweep: PendingSIPASweep, opts: UpsertPendingSIPASweepOptions = {}): Promise<void> {
    const wake = opts.wake ? 1 : 0;
    const now = iso(sweep.updatedAt ?? new Date());
    const createdAt = iso(sweep.createdAt ?? new Date());
    await this.db.run(
      `
        INSERT INTO pending_sipa_sweeps
          (sipa, token, last_checked_at, next_check_at, last_reason, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM blocked_sipas WHERE sipa = ?)
        ON CONFLICT(sipa, token) DO UPDATE SET
          next_check_at = CASE WHEN ? THEN NULL ELSE pending_sipa_sweeps.next_check_at END,
          last_reason = CASE WHEN ? THEN NULL ELSE pending_sipa_sweeps.last_reason END,
          updated_at = excluded.updated_at
      `,
      normalizeAddress(sweep.sipa),
      normalizeAddress(sweep.token),
      iso(sweep.lastCheckedAt),
      iso(sweep.nextCheckAt),
      sweep.lastReason ?? null,
      createdAt,
      now,
      normalizeAddress(sweep.sipa),
      wake,
      wake,
    );
  }

  async getPendingSIPASweep(target: PendingSIPASweepTarget): Promise<PendingSIPASweep | undefined> {
    const row = await this.db.get<Row>(
      'SELECT * FROM pending_sipa_sweeps WHERE sipa = ? AND token = ?',
      normalizeAddress(target.sipa),
      normalizeAddress(target.token),
    );
    return row ? pendingSIPASweepFromRow(row) : undefined;
  }

  async listPendingSIPASweeps(filter: PendingSIPASweepFilter = {}): Promise<PendingSIPASweep[]> {
    if (filter.limit !== undefined && filter.limit <= 0) {
      return [];
    }

    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.dueAt) {
      where.push('(next_check_at IS NULL OR next_check_at <= ?)');
      params.push(filter.dueAt.toISOString());
    }

    const limit = filter.limit === undefined ? '' : ' LIMIT ?';
    if (filter.limit !== undefined) {
      params.push(filter.limit);
    }

    const rows = await this.db.all<Row[]>(
      `
        SELECT *
        FROM pending_sipa_sweeps
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY COALESCE(next_check_at, created_at) ASC, sipa ASC, token ASC
        ${limit}
      `,
      ...params,
    );
    return rows.map(pendingSIPASweepFromRow);
  }

  /** Set backoff for a `(sipa, token)` sweep target. */
  async updatePendingSIPASweepRetry(target: PendingSIPASweepTarget, retry: PendingSIPASweepRetry): Promise<boolean> {
    const result = await this.db.run(
      `
        UPDATE pending_sipa_sweeps
        SET last_checked_at = ?, next_check_at = ?, last_reason = ?, updated_at = ?
        WHERE sipa = ? AND token = ?
      `,
      iso(retry.lastCheckedAt ?? new Date()),
      iso(retry.nextCheckAt),
      retry.lastReason ?? null,
      iso(new Date()),
      normalizeAddress(target.sipa),
      normalizeAddress(target.token),
    );
    return (result.changes ?? 0) > 0;
  }

  async deletePendingSIPASweepsForTarget(target: PendingSIPASweepTarget): Promise<boolean> {
    const result = await this.db.run(
      'DELETE FROM pending_sipa_sweeps WHERE sipa = ? AND token = ?',
      normalizeAddress(target.sipa),
      normalizeAddress(target.token),
    );
    return (result.changes ?? 0) > 0;
  }

  // Record the block and clear any existing pending sweeps for the SIPA in one transaction, so no stale work item
  // (for any token) survives the block.
  async blockSIPA(sipa: EthAddress, reason?: string): Promise<void> {
    const address = normalizeAddress(sipa);
    let committed = false;
    await this.db.exec('BEGIN IMMEDIATE');
    try {
      await this.db.run(
        'INSERT INTO blocked_sipas (sipa, reason, created_at) VALUES (?, ?, ?) ON CONFLICT(sipa) DO NOTHING',
        address,
        reason ?? null,
        iso(new Date()),
      );
      await this.db.run('DELETE FROM pending_sipa_sweeps WHERE sipa = ?', address);
      await this.db.exec('COMMIT');
      committed = true;
    } finally {
      if (!committed) {
        await this.db.exec('ROLLBACK').catch(() => undefined);
      }
    }
  }

  async listBlockedSIPAs(): Promise<EthAddress[]> {
    const rows = await this.db.all<Row[]>('SELECT sipa FROM blocked_sipas');
    return rows.map(row => EthAddress.fromString(row.sipa as string));
  }

  async recordSIPASweepTrigger(trigger: SIPASweepTrigger): Promise<void> {
    await this.db.run(
      `
        INSERT INTO sipa_sweep_triggers
          (
            trigger_id, sipa, token, source, chain_id, block, tx_hash, log_index, balance, observed_at
          )
        VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(trigger_id) DO NOTHING
      `,
      trigger.triggerId,
      normalizeAddress(trigger.sipa),
      normalizeAddress(trigger.token),
      trigger.source,
      trigger.chainId.toString(),
      trigger.block?.toString() ?? null,
      normalizeOptionalHash(trigger.txHash),
      trigger.logIndex ?? null,
      trigger.balance?.toString() ?? null,
      iso(trigger.observedAt ?? new Date()),
    );
  }

  async listSIPASweepTriggers(target?: PendingSIPASweepTarget): Promise<SIPASweepTrigger[]> {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (target) {
      where.push('sipa = ? AND token = ?');
      params.push(normalizeAddress(target.sipa)!, normalizeAddress(target.token)!);
    }

    const rows = await this.db.all<Row[]>(
      `
        SELECT *
        FROM sipa_sweep_triggers
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY observed_at ASC, trigger_id ASC
      `,
      ...params,
    );
    return rows.map(sipaSweepTriggerFromRow);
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
    const leaseExpiresAt = new Date(now.getTime() + leaseTtlMs);
    const row = await this.db.get<Row>(
      `
        UPDATE withdrawal_jobs
        SET leased_by = ?, lease_expires_at = ?, updated_at = ?
        WHERE id = (
          SELECT id
          FROM withdrawal_jobs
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
    return row ? withdrawalJobFromRow(row) : undefined;
  }

  async releaseWithdrawalJob(id: string, workerId: string): Promise<boolean> {
    const result = await this.db.run(
      `
        UPDATE withdrawal_jobs
        SET leased_by = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND leased_by = ?
      `,
      iso(new Date()),
      id,
      workerId,
    );
    return (result.changes ?? 0) > 0;
  }

  async updateWithdrawalJobStatus(id: string, status: WithdrawalJobStatus): Promise<boolean> {
    const result = await this.db.run(
      `
        UPDATE withdrawal_jobs
        SET status = ?, updated_at = ?
        WHERE id = ?
      `,
      status,
      iso(new Date()),
      id,
    );
    return (result.changes ?? 0) > 0;
  }

  async upsertDepositTxLink(link: DepositTxLink): Promise<void> {
    await this.db.run(
      `
        INSERT INTO deposit_tx_link
          (deposit_address, token, account, state_id, tx_hash, submitted_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(deposit_address, token) DO UPDATE SET
          account = excluded.account,
          state_id = excluded.state_id,
          tx_hash = excluded.tx_hash,
          submitted_at = excluded.submitted_at
      `,
      normalizeAddress(link.sipa),
      normalizeAddress(link.token),
      link.account.toLowerCase(),
      link.stateId,
      normalizeHash(link.txHash),
      iso(link.submittedAt),
    );
  }

  async getDepositTxLink(target: DepositTxLinkTarget): Promise<DepositTxLink | undefined> {
    const row = await this.db.get<Row>(
      'SELECT * FROM deposit_tx_link WHERE deposit_address = ? AND token = ?',
      normalizeAddress(target.sipa),
      normalizeAddress(target.token),
    );
    return row ? depositTxLinkFromRow(row) : undefined;
  }

  async deleteDepositTxLink(target: DepositTxLinkTarget): Promise<boolean> {
    const result = await this.db.run(
      'DELETE FROM deposit_tx_link WHERE deposit_address = ? AND token = ?',
      normalizeAddress(target.sipa),
      normalizeAddress(target.token),
    );
    return (result.changes ?? 0) > 0;
  }

  private async migrate(): Promise<void> {
    await this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS relayer_deployment (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS log_cursors (
        source TEXT NOT NULL,
        network_name TEXT NOT NULL,
        address TEXT NOT NULL,
        block_number TEXT NOT NULL,
        log_offset TEXT,
        updated_at TEXT NOT NULL,
        last_polled_at TEXT NOT NULL,
        PRIMARY KEY (source, network_name, address)
      );

      CREATE TABLE IF NOT EXISTS known_sipas (
        sipa TEXT PRIMARY KEY,
        registry TEXT NOT NULL,
        sipa_broadcaster TEXT NOT NULL,
        l2_log_id TEXT NOT NULL,
        resolver TEXT,
        recipient_hash TEXT NOT NULL,
        recovery_address TEXT NOT NULL,
        rollup_version TEXT NOT NULL,
        deposit_pool TEXT NOT NULL,
        deposit_fee_store TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS known_sipas_l2_log_idx
        ON known_sipas(sipa_broadcaster, l2_log_id);

      CREATE TABLE IF NOT EXISTS pending_sipa_sweeps (
        sipa TEXT NOT NULL,
        token TEXT NOT NULL,
        last_checked_at TEXT,
        next_check_at TEXT,
        last_reason TEXT CHECK (last_reason IS NULL OR last_reason IN (${pendingSweepReasonSql()})),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (sipa, token),
        FOREIGN KEY (sipa) REFERENCES known_sipas(sipa) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sipa_sweep_triggers (
        trigger_id TEXT PRIMARY KEY,
        sipa TEXT NOT NULL,
        token TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN (${sipaSweepTriggerSourceSql()})),
        chain_id TEXT NOT NULL,
        block TEXT,
        tx_hash TEXT,
        log_index INTEGER,
        balance TEXT,
        observed_at TEXT NOT NULL,
        FOREIGN KEY (sipa) REFERENCES known_sipas(sipa) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS sipa_sweep_triggers_target_idx
        ON sipa_sweep_triggers(sipa, token, observed_at);

      CREATE TABLE IF NOT EXISTS blocked_sipas (
        sipa TEXT PRIMARY KEY,
        reason TEXT,
        created_at TEXT NOT NULL
      );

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

      CREATE TABLE IF NOT EXISTS l1_tx_states (
        account TEXT NOT NULL,
        id INTEGER NOT NULL,
        status INTEGER NOT NULL,
        nonce INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        PRIMARY KEY (account, id)
      );

      CREATE TABLE IF NOT EXISTS l1_tx_state_seq (
        account TEXT PRIMARY KEY,
        next_id INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS deposit_tx_link (
        deposit_address TEXT NOT NULL,
        token TEXT NOT NULL,
        account TEXT NOT NULL,
        state_id INTEGER NOT NULL,
        tx_hash TEXT NOT NULL,
        submitted_at TEXT NOT NULL,
        PRIMARY KEY (deposit_address, token)
      );

      CREATE INDEX IF NOT EXISTS deposit_tx_link_state_idx
        ON deposit_tx_link(account, state_id);
    `);
  }
}

/** Convenience factory used by the runner and tests. */
export function openSqliteStateStore(filename: string, deployment: RelayerDeployment): Promise<SqliteStateStore> {
  return SqliteStateStore.open(filename, deployment);
}

function l1CursorFromRow(row: Row): L1LogCursor {
  return {
    source: stringField(row, 'source') as LogCursorSource,
    networkName: stringField(row, 'network_name'),
    address: EthAddress.fromString(stringField(row, 'address')),
    blockNumber: BigInt(stringField(row, 'block_number')),
    updatedAt: dateField(row, 'updated_at'),
    lastPolledAt: dateField(row, 'last_polled_at'),
  };
}

function l2CursorFromRow(row: Row): L2LogCursor {
  return {
    source: stringField(row, 'source') as LogCursorSource,
    networkName: stringField(row, 'network_name'),
    address: AztecAddress.fromStringUnsafe(stringField(row, 'address')),
    blockNumber: BigInt(stringField(row, 'block_number')),
    logOffset: bigintField(row, 'log_offset', { optional: true }),
    updatedAt: dateField(row, 'updated_at'),
    lastPolledAt: dateField(row, 'last_polled_at'),
  };
}

function knownSIPAFromRow(row: Row): KnownSIPA {
  const resolver = stringField(row, 'resolver', { optional: true });
  return {
    registry: EthAddress.fromString(stringField(row, 'registry')),
    sipaBroadcaster: AztecAddress.fromStringUnsafe(stringField(row, 'sipa_broadcaster')),
    l2LogId: stringField(row, 'l2_log_id'),
    resolver: resolver === undefined ? undefined : EthAddress.fromString(resolver),
    recipientHash: Buffer32.fromString(stringField(row, 'recipient_hash')),
    recoveryAddress: EthAddress.fromString(stringField(row, 'recovery_address')),
    rollupVersion: BigInt(stringField(row, 'rollup_version')),
    depositPool: EthAddress.fromString(stringField(row, 'deposit_pool')),
    depositFeeStore: EthAddress.fromString(stringField(row, 'deposit_fee_store')),
    sipa: EthAddress.fromString(stringField(row, 'sipa')),
    createdAt: dateField(row, 'created_at'),
    updatedAt: dateField(row, 'updated_at'),
  };
}

function pendingSIPASweepFromRow(row: Row): PendingSIPASweep {
  return {
    sipa: EthAddress.fromString(stringField(row, 'sipa')),
    token: EthAddress.fromString(stringField(row, 'token')),
    lastCheckedAt: dateField(row, 'last_checked_at', { optional: true }),
    nextCheckAt: dateField(row, 'next_check_at', { optional: true }),
    lastReason: stringField(row, 'last_reason', { optional: true }) as PendingSIPASweep['lastReason'],
    createdAt: dateField(row, 'created_at'),
    updatedAt: dateField(row, 'updated_at'),
  };
}

function sipaSweepTriggerFromRow(row: Row): SIPASweepTrigger {
  return {
    triggerId: stringField(row, 'trigger_id'),
    sipa: EthAddress.fromString(stringField(row, 'sipa')),
    token: EthAddress.fromString(stringField(row, 'token')),
    source: stringField(row, 'source') as SIPASweepTrigger['source'],
    chainId: BigInt(stringField(row, 'chain_id')),
    block: bigintField(row, 'block', { optional: true }),
    txHash: stringField(row, 'tx_hash', { optional: true }) as Hex | undefined,
    logIndex: numberField(row, 'log_index', { optional: true }),
    balance: bigintField(row, 'balance', { optional: true }),
    observedAt: dateField(row, 'observed_at'),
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
    leasedBy: stringField(row, 'leased_by', { optional: true }),
    leaseExpiresAt: dateField(row, 'lease_expires_at', { optional: true }),
  };
}

function depositTxLinkFromRow(row: Row): DepositTxLink {
  return {
    sipa: EthAddress.fromString(stringField(row, 'deposit_address')),
    token: EthAddress.fromString(stringField(row, 'token')),
    account: stringField(row, 'account'),
    stateId: numberField(row, 'state_id'),
    txHash: stringField(row, 'tx_hash') as Hex,
    submittedAt: dateField(row, 'submitted_at'),
  };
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

function pendingSweepReasonSql(): string {
  return PENDING_SIPA_SWEEP_REASONS.map(reason => `'${reason}'`).join(', ');
}

function sipaSweepTriggerSourceSql(): string {
  return SIPA_SWEEP_TRIGGER_SOURCES.map(source => `'${source}'`).join(', ');
}

function relayerDeploymentEntries(deployment: RelayerDeployment): Array<[string, string]> {
  const entries: Array<[string, string]> = [
    ['chainId', deployment.chainId.toString()],
    ['portal', normalizeRequiredAddress(deployment.portal)],
    ['l2Token', normalizeL2Address(deployment.l2Token)],
    ['rollupVersion', deployment.rollupVersion.toString()],
  ];
  if (deployment.registry !== undefined) {
    entries.push(['registry', normalizeRequiredAddress(deployment.registry)]);
  }
  if (deployment.sipaBroadcaster !== undefined) {
    entries.push(['sipaBroadcaster', normalizeL2Address(deployment.sipaBroadcaster)]);
  }
  return entries;
}

function assertDeploymentMatches(entries: Array<[string, string]>, existing: Map<string, string>): void {
  for (const [name, value] of entries) {
    const stored = existing.get(name);
    if (stored !== undefined && stored !== value) {
      throw new Error(
        `state database deployment mismatch for ${name}: stored ${stored}, configured ${value}. ` +
          'Use a different state path for a different Oxide deployment.',
      );
    }
  }
}

async function populateMissingDeploymentKeys(
  db: SqliteDatabase,
  entries: Array<[string, string]>,
  existing: Map<string, string>,
): Promise<void> {
  for (const [name, value] of entries) {
    if (existing.get(name) === undefined) {
      await db.run('INSERT INTO relayer_deployment (name, value) VALUES (?, ?)', name, value);
    }
  }
}

function normalizeRequiredAddress(value: string): string {
  return EthAddress.fromString(value).toString();
}

function normalizeAddress(value: EthAddress | string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  return (typeof value === 'string' ? EthAddress.fromString(value) : value).toString();
}

function normalizeL2Address(value: AztecAddress | string): string {
  return (typeof value === 'string' ? AztecAddress.fromStringUnsafe(value) : value).toString();
}

function normalizeHash(value: Buffer32 | string): string {
  return (typeof value === 'string' ? Buffer32.fromString(value) : value).toString();
}

function normalizeOptionalHash(value: string | undefined): string | null {
  return value === undefined ? null : normalizeHash(value);
}

function iso(value: Date | undefined): string | null {
  return value ? value.toISOString() : null;
}
