import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Buffer32 } from '@aztec/foundation/buffer';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { WithdrawalPortalContext } from '@oxide/atlatl-oxide/types.js';
import type { WithdrawalJobStore } from '@oxide/atlatl-oxide/withdrawal_store.js';
import { getWithdrawalPayloadHash } from '@oxide/oxide-lib/withdrawal_payload.js';

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { type Database, open } from 'sqlite';
import sqlite3Driver, { type Database as Sqlite3Database, type Statement as Sqlite3Statement } from 'sqlite3';
import type { Hex } from 'viem';

import { type Row, bigintField, dateField, numberField, stringField } from './row_fields.js';
import { SqliteWithdrawalJobStore } from './sqlite_withdrawal_job_store.js';
import {
  L1_OPERATION_STATUSES,
  PENDING_L1_OPERATION_REASONS,
  PENDING_SIPA_SWEEP_REASONS,
  SIPA_SWEEP_TRIGGER_SOURCES,
} from './types.js';
import type {
  KnownSIPA,
  L1LogCursor,
  L1OperationStatus,
  L2LogCursor,
  LogCursorSource,
  PendingL1Operation,
  PendingL1OperationFilter,
  PendingL1OperationRetry,
  PendingSIPASweep,
  PendingSIPASweepFilter,
  PendingSIPASweepRetry,
  PendingSIPASweepTarget,
  RelayerDeployment,
  SIPASweepTrigger,
  StateStore,
  UpsertPendingSIPASweepOptions,
  WithdrawalPayload,
} from './types.js';

type SqliteDatabase = Database<Sqlite3Database, Sqlite3Statement>;

/**
 * SQLite caps a query at 32766 bound parameters (`SQLITE_MAX_VARIABLE_NUMBER`). `findKnownUnblockedSIPAs` binds one
 * parameter per candidate, so a large candidate set is chunked well under that limit rather than left to fail once
 * it's crossed.
 */
const MAX_SIPA_CANDIDATES_PER_QUERY = 500;

/** SQLite implementation of the relayer operational state store. */
export class SqliteStateStore implements StateStore {
  private readonly extraConnections: SqliteDatabase[] = [];

  private constructor(
    private readonly db: SqliteDatabase,
    private readonly filename: string,
  ) {}

  static async open(filename: string, deployment: RelayerDeployment): Promise<SqliteStateStore> {
    await mkdir(path.dirname(path.resolve(filename)), { recursive: true });
    // sqlite3 is a CJS native addon: its exports resolve as ESM named imports only as types, so the
    // runtime driver class comes off the default import.
    // eslint-disable-next-line import-x/no-named-as-default-member
    const db = await open({ filename, driver: sqlite3Driver.Database });
    await db.exec('PRAGMA busy_timeout = 5000');
    const store = new SqliteStateStore(db, filename);
    await store.migrate();
    await store.ensureDeployment(deployment);
    return store;
  }

  async close(): Promise<void> {
    for (const conn of this.extraConnections) {
      await conn.close();
    }
    await this.db.close();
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
      cursor.blockHash,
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
      undefined, // L2 cursors don't use block hash. Only L1 cursors do, for reorg detection
      cursor.lastPolledAt ?? cursor.updatedAt,
    );
  }

  async getL2Cursor(key: Pick<L2LogCursor, 'source' | 'networkName' | 'address'>): Promise<L2LogCursor | undefined> {
    const row = await this.getCursorRow(key.source, key.networkName, key.address.toString());
    return row ? l2CursorFromRow(row) : undefined;
  }

  /**
   * `last_polled_at` is bumped on every write so it doubles as a watcher heartbeat. L1 cursors carry a `blockHash`
   * and overwrite block/hash unconditionally, since a reorg rewind must move them backwards. L2 cursors track the
   * proven (final) tip, so a lower block number can only be a stale node read and is ignored.
   */
  private async upsertCursorRow(
    source: string,
    networkName: string,
    address: string,
    blockNumber: bigint,
    blockHash: Hex | undefined,
    polledAt: Date | undefined,
  ): Promise<void> {
    const ts = iso(polledAt ?? new Date());
    if (blockHash !== undefined) {
      await this.db.run(
        `
          INSERT INTO log_cursors
            (source, network_name, address, block_number, block_hash, updated_at, last_polled_at)
          VALUES
            (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(source, network_name, address) DO UPDATE SET
            block_number = excluded.block_number,
            block_hash = excluded.block_hash,
            updated_at = excluded.updated_at,
            last_polled_at = excluded.last_polled_at
        `,
        source,
        networkName,
        address,
        blockNumber.toString(),
        blockHash,
        ts,
        ts,
      );
      return;
    }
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
        SELECT source, network_name, address, block_number, block_hash, updated_at, last_polled_at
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
            sipa, registry, sipa_broadcaster, l2_log_id, resolver, implementation, intent_hash, intent_payload,
            recovery_address, rollup_version, deposit_pool, deposit_fee_store, resweepable, created_at, updated_at
          )
        VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(sipa) DO UPDATE SET
          registry = excluded.registry,
          sipa_broadcaster = excluded.sipa_broadcaster,
          l2_log_id = excluded.l2_log_id,
          resolver = excluded.resolver,
          implementation = excluded.implementation,
          intent_hash = excluded.intent_hash,
          intent_payload = excluded.intent_payload,
          recovery_address = excluded.recovery_address,
          rollup_version = excluded.rollup_version,
          deposit_pool = excluded.deposit_pool,
          deposit_fee_store = excluded.deposit_fee_store,
          resweepable = excluded.resweepable,
          updated_at = excluded.updated_at
      `,
      normalizeAddress(sipa.sipa),
      normalizeAddress(sipa.registry),
      normalizeL2Address(sipa.sipaBroadcaster),
      sipa.l2LogId,
      normalizeAddress(sipa.resolver),
      normalizeAddress(sipa.implementation),
      normalizeHash(sipa.intentHash),
      `0x${sipa.intentPayload.toString('hex')}`,
      normalizeAddress(sipa.recoveryAddress),
      sipa.rollupVersion.toString(),
      normalizeAddress(sipa.depositPool),
      normalizeAddress(sipa.depositFeeStore),
      sipa.resweepable ? 1 : 0,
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

  async findKnownUnblockedSIPAs(recipients: EthAddress[]): Promise<EthAddress[]> {
    if (recipients.length === 0) {
      return [];
    }
    const matched = new Set<string>();
    for (let i = 0; i < recipients.length; i += MAX_SIPA_CANDIDATES_PER_QUERY) {
      const chunk = recipients.slice(i, i + MAX_SIPA_CANDIDATES_PER_QUERY);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = await this.db.all<Row[]>(
        `
          SELECT ks.sipa
          FROM known_sipas ks
          WHERE ks.sipa IN (${placeholders})
            AND ks.retired_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM blocked_sipas bs WHERE bs.sipa = ks.sipa)
        `,
        ...chunk.map(a => normalizeAddress(a)!),
      );
      rows.forEach(row => matched.add(stringField(row, 'sipa')));
    }
    return [...matched].map(s => EthAddress.fromString(s));
  }

  async listSIPAsDueForBalanceCheck(before: Date, limit: number): Promise<EthAddress[]> {
    if (limit <= 0) {
      return [];
    }
    const rows = await this.db.all<Row[]>(
      `
        SELECT ks.sipa
        FROM known_sipas ks
        WHERE ks.retired_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM blocked_sipas bs WHERE bs.sipa = ks.sipa)
          AND (ks.last_balance_checked_at IS NULL OR ks.last_balance_checked_at < ?)
        ORDER BY (ks.last_balance_checked_at IS NULL) DESC, ks.last_balance_checked_at ASC
        LIMIT ?
      `,
      before.toISOString(),
      limit,
    );
    return rows.map(row => EthAddress.fromString(stringField(row, 'sipa')));
  }

  async markSIPABalanceChecked(sipa: EthAddress, at: Date = new Date()): Promise<void> {
    await this.db.run(
      'UPDATE known_sipas SET last_balance_checked_at = ? WHERE sipa = ?',
      iso(at),
      normalizeAddress(sipa),
    );
  }

  async retireKnownSIPA(sipa: EthAddress): Promise<boolean> {
    const address = normalizeAddress(sipa);
    const now = iso(new Date());
    const result = await this.db.run(
      'UPDATE known_sipas SET retired_at = ?, updated_at = ? WHERE sipa = ? AND retired_at IS NULL',
      now,
      now,
      address,
    );
    await this.db.run('DELETE FROM pending_sipa_sweeps WHERE sipa = ?', address);
    return (result.changes ?? 0) > 0;
  }

  /**
   * Idempotent target insert for blocked-free, unretired SIPAs. Balance bootstraps preserve an existing retry
   * backoff, while transfer triggers can wake a backed-off target by clearing `next_check_at` and `last_reason`.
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
          AND NOT EXISTS (SELECT 1 FROM known_sipas WHERE sipa = ? AND retired_at IS NOT NULL)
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

  async deleteSIPASweepTriggersFromBlock(block: bigint): Promise<number> {
    const result = await this.db.run(
      'DELETE FROM sipa_sweep_triggers WHERE block IS NOT NULL AND CAST(block AS INTEGER) >= CAST(? AS INTEGER)',
      block.toString(),
    );
    return result.changes ?? 0;
  }

  // Build the write-through withdrawal job store for the withdrawal processor over this store's database. It gets a
  // dedicated connection so its multi-statement transactions cannot capture (and roll back) unrelated writes from
  // the deposit relayer, which shares the main connection. WAL (set at migrate) lets the two connections write
  // concurrently, each waiting out the other via busy_timeout. `:memory:` databases cannot be shared across
  // connections, so those reuse the main one.
  async createWithdrawalJobStore(portals: WithdrawalPortalContext[]): Promise<WithdrawalJobStore> {
    let db = this.db;
    if (this.filename !== ':memory:') {
      // eslint-disable-next-line import-x/no-named-as-default-member
      db = await open({ filename: this.filename, driver: sqlite3Driver.Database });
      await db.exec('PRAGMA busy_timeout = 5000');
      this.extraConnections.push(db);
    }
    return SqliteWithdrawalJobStore.create(db, portals);
  }

  async upsertPendingL1Operation(operation: PendingL1Operation): Promise<void> {
    const now = iso(operation.updatedAt ?? new Date());
    await this.db.run(
      `
        INSERT INTO pending_l1_operations
          (
            operation_id, sipa_broadcaster, l2_tx_hash, l2_block_number, target, payout_token, calldata,
            status, attempts, last_checked_at, next_check_at, last_reason, created_at, updated_at
          )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(operation_id) DO NOTHING
      `,
      operation.operationId.toLowerCase(),
      normalizeL2Address(operation.sipaBroadcaster),
      operation.l2TxHash,
      operation.l2BlockNumber.toString(),
      normalizeAddress(operation.target),
      normalizeAddress(operation.payoutToken),
      operation.calldata,
      operation.status,
      operation.attempts,
      iso(operation.lastCheckedAt),
      iso(operation.nextCheckAt),
      operation.lastReason ?? null,
      iso(operation.createdAt ?? new Date()),
      now,
    );
  }

  async getPendingL1Operation(operationId: Hex): Promise<PendingL1Operation | undefined> {
    const row = await this.db.get<Row>(
      'SELECT * FROM pending_l1_operations WHERE operation_id = ?',
      operationId.toLowerCase(),
    );
    return row ? pendingL1OperationFromRow(row) : undefined;
  }

  async hasL1OperationsForL2Tx(sipaBroadcaster: AztecAddress, l2TxHash: string): Promise<boolean> {
    const row = await this.db.get<Row>(
      'SELECT 1 AS present FROM pending_l1_operations WHERE sipa_broadcaster = ? AND l2_tx_hash = ? LIMIT 1',
      normalizeL2Address(sipaBroadcaster),
      l2TxHash,
    );
    return row !== undefined;
  }

  async listPendingL1Operations(filter: PendingL1OperationFilter = {}): Promise<PendingL1Operation[]> {
    if (filter.limit !== undefined && filter.limit <= 0) {
      return [];
    }

    const where: string[] = ["status = 'pending'"];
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
        FROM pending_l1_operations
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(next_check_at, created_at) ASC, operation_id ASC
        ${limit}
      `,
      ...params,
    );
    return rows.map(pendingL1OperationFromRow);
  }

  async updatePendingL1OperationRetry(operationId: Hex, retry: PendingL1OperationRetry): Promise<boolean> {
    const result = await this.db.run(
      `
        UPDATE pending_l1_operations
        SET last_checked_at = ?, next_check_at = ?, last_reason = ?, updated_at = ?,
            attempts = attempts + ?
        WHERE operation_id = ?
      `,
      iso(retry.lastCheckedAt ?? new Date()),
      iso(retry.nextCheckAt),
      retry.lastReason ?? null,
      iso(new Date()),
      retry.incrementAttempts ? 1 : 0,
      operationId.toLowerCase(),
    );
    return (result.changes ?? 0) > 0;
  }

  async setL1OperationStatus(operationId: Hex, status: L1OperationStatus): Promise<boolean> {
    const result = await this.db.run(
      'UPDATE pending_l1_operations SET status = ?, updated_at = ? WHERE operation_id = ?',
      status,
      iso(new Date()),
      operationId.toLowerCase(),
    );
    return (result.changes ?? 0) > 0;
  }

  async upsertWithdrawalPayload(payload: WithdrawalPayload): Promise<void> {
    const now = iso(payload.updatedAt ?? new Date());
    if (!Number.isInteger(payload.payloadType) || payload.payloadType < 0 || payload.payloadType > 0xff) {
      throw new Error(`withdrawal payload type must be a u8: ${payload.payloadType}`);
    }
    if (!getWithdrawalPayloadHash(payload.payload).equals(payload.payloadHash)) {
      throw new Error('withdrawal payload hash does not match payload bytes');
    }
    if (
      (payload.source === 'broadcast' &&
        (payload.sipaBroadcaster === undefined ||
          payload.sourceTxHash === undefined ||
          payload.sourceBlockNumber === undefined)) ||
      (payload.source === 'out-of-band' &&
        (payload.sipaBroadcaster !== undefined ||
          payload.sourceTxHash !== undefined ||
          payload.sourceBlockNumber !== undefined))
    ) {
      throw new Error(`withdrawal payload source metadata does not match ${payload.source}`);
    }
    await this.db.run(
      `
        INSERT INTO withdrawal_payloads
          (
            content_hash, payload_hash, payload_type, payload, source, sipa_broadcaster, source_tx_hash,
            source_block_number, created_at, updated_at
          )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(content_hash, payload_hash) DO UPDATE SET
          updated_at = excluded.updated_at
      `,
      payload.contentHash.toString(),
      payload.payloadHash.toString(),
      payload.payloadType,
      payload.payload,
      payload.source,
      payload.sipaBroadcaster === undefined ? null : normalizeL2Address(payload.sipaBroadcaster),
      payload.sourceTxHash ?? null,
      payload.sourceBlockNumber?.toString() ?? null,
      iso(payload.createdAt ?? new Date()),
      now,
    );
  }

  async getWithdrawalPayload(contentHash: Fr, payloadHash: Fr): Promise<WithdrawalPayload | undefined> {
    const row = await this.db.get<Row>(
      'SELECT * FROM withdrawal_payloads WHERE content_hash = ? AND payload_hash = ?',
      contentHash.toString(),
      payloadHash.toString(),
    );
    return row ? withdrawalPayloadFromRow(row) : undefined;
  }

  async listWithdrawalPayloads(contentHash: Fr): Promise<WithdrawalPayload[]> {
    const rows = await this.db.all<Row[]>(
      `
        SELECT * FROM withdrawal_payloads
        WHERE content_hash = ?
        ORDER BY created_at ASC, payload_hash ASC
      `,
      contentHash.toString(),
    );
    return rows.map(withdrawalPayloadFromRow);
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
        block_hash TEXT,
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
        implementation TEXT NOT NULL,
        intent_hash TEXT NOT NULL,
        intent_payload TEXT NOT NULL,
        recovery_address TEXT NOT NULL,
        rollup_version TEXT NOT NULL,
        deposit_pool TEXT NOT NULL,
        deposit_fee_store TEXT NOT NULL,
        resweepable INTEGER NOT NULL,
        retired_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_balance_checked_at TEXT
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

      CREATE TABLE IF NOT EXISTS pending_l1_operations (
        operation_id TEXT PRIMARY KEY,
        sipa_broadcaster TEXT NOT NULL,
        l2_tx_hash TEXT NOT NULL,
        l2_block_number TEXT NOT NULL,
        target TEXT NOT NULL,
        payout_token TEXT NOT NULL,
        calldata BLOB NOT NULL,
        status TEXT NOT NULL CHECK (status IN (${l1OperationStatusSql()})),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_checked_at TEXT,
        next_check_at TEXT,
        last_reason TEXT CHECK (last_reason IS NULL OR last_reason IN (${pendingL1OperationReasonSql()})),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS pending_l1_operations_l2_tx_idx
        ON pending_l1_operations(sipa_broadcaster, l2_tx_hash);

      CREATE TABLE IF NOT EXISTS withdrawal_payloads (
        content_hash TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        payload_type INTEGER NOT NULL CHECK (payload_type >= 0 AND payload_type <= 255),
        payload BLOB NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('broadcast', 'out-of-band')),
        sipa_broadcaster TEXT,
        source_tx_hash TEXT,
        source_block_number TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (content_hash, payload_hash),
        CHECK (
          (source = 'broadcast' AND sipa_broadcaster IS NOT NULL AND source_tx_hash IS NOT NULL AND source_block_number IS NOT NULL)
          OR
          (source = 'out-of-band' AND sipa_broadcaster IS NULL AND source_tx_hash IS NULL AND source_block_number IS NULL)
        )
      );

      CREATE INDEX IF NOT EXISTS withdrawal_payloads_content_hash_idx
        ON withdrawal_payloads(content_hash);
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
    blockHash: stringField(row, 'block_hash', { optional: true }) as Hex | undefined,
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
    implementation: EthAddress.fromString(stringField(row, 'implementation')),
    intentHash: Buffer32.fromString(stringField(row, 'intent_hash')),
    intentPayload: Buffer.from(stringField(row, 'intent_payload').slice(2), 'hex'),
    recoveryAddress: EthAddress.fromString(stringField(row, 'recovery_address')),
    rollupVersion: BigInt(stringField(row, 'rollup_version')),
    depositPool: EthAddress.fromString(stringField(row, 'deposit_pool')),
    depositFeeStore: EthAddress.fromString(stringField(row, 'deposit_fee_store')),
    resweepable: numberField(row, 'resweepable') !== 0,
    retiredAt: dateField(row, 'retired_at', { optional: true }),
    sipa: EthAddress.fromString(stringField(row, 'sipa')),
    createdAt: dateField(row, 'created_at'),
    updatedAt: dateField(row, 'updated_at'),
    lastBalanceCheckedAt: dateField(row, 'last_balance_checked_at', { optional: true }),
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

function pendingL1OperationFromRow(row: Row): PendingL1Operation {
  const calldata = row.calldata;
  if (!Buffer.isBuffer(calldata)) {
    throw new Error(`pending_l1_operations.calldata is not a BLOB for ${stringField(row, 'operation_id')}`);
  }
  return {
    operationId: stringField(row, 'operation_id') as Hex,
    sipaBroadcaster: AztecAddress.fromStringUnsafe(stringField(row, 'sipa_broadcaster')),
    l2TxHash: stringField(row, 'l2_tx_hash'),
    l2BlockNumber: BigInt(stringField(row, 'l2_block_number')),
    target: EthAddress.fromString(stringField(row, 'target')),
    payoutToken: EthAddress.fromString(stringField(row, 'payout_token')),
    calldata,
    status: stringField(row, 'status') as PendingL1Operation['status'],
    attempts: numberField(row, 'attempts'),
    lastCheckedAt: dateField(row, 'last_checked_at', { optional: true }),
    nextCheckAt: dateField(row, 'next_check_at', { optional: true }),
    lastReason: stringField(row, 'last_reason', { optional: true }) as PendingL1Operation['lastReason'],
    createdAt: dateField(row, 'created_at'),
    updatedAt: dateField(row, 'updated_at'),
  };
}

function withdrawalPayloadFromRow(row: Row): WithdrawalPayload {
  const payload = row.payload;
  if (!Buffer.isBuffer(payload)) {
    throw new Error(`withdrawal_payloads.payload is not a BLOB for ${stringField(row, 'content_hash')}`);
  }
  return {
    contentHash: Fr.fromString(stringField(row, 'content_hash')),
    payloadType: numberField(row, 'payload_type'),
    payloadHash: Fr.fromString(stringField(row, 'payload_hash')),
    payload,
    source: stringField(row, 'source') as WithdrawalPayload['source'],
    sipaBroadcaster: optionalL2Address(row, 'sipa_broadcaster'),
    sourceTxHash: stringField(row, 'source_tx_hash', { optional: true }),
    sourceBlockNumber: bigintField(row, 'source_block_number', { optional: true }),
    createdAt: dateField(row, 'created_at'),
    updatedAt: dateField(row, 'updated_at'),
  };
}

function optionalL2Address(row: Row, key: string): AztecAddress | undefined {
  const value = stringField(row, key, { optional: true });
  return value === undefined ? undefined : AztecAddress.fromStringUnsafe(value);
}

function pendingSweepReasonSql(): string {
  return PENDING_SIPA_SWEEP_REASONS.map(reason => `'${reason}'`).join(', ');
}

function sipaSweepTriggerSourceSql(): string {
  return SIPA_SWEEP_TRIGGER_SOURCES.map(source => `'${source}'`).join(', ');
}

function pendingL1OperationReasonSql(): string {
  return PENDING_L1_OPERATION_REASONS.map(reason => `'${reason}'`).join(', ');
}

function l1OperationStatusSql(): string {
  return L1_OPERATION_STATUSES.map(status => `'${status}'`).join(', ');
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
