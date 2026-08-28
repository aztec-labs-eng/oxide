import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import type { DiscoveryCursor, WithdrawalJob, WithdrawalPortalContext } from '@oxide/atlatl-oxide/types.js';
import type { NewWithdrawalJob } from '@oxide/atlatl-oxide/withdrawal_store.js';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Database, open } from 'sqlite';
import sqlite3Driver from 'sqlite3';

import { SqliteWithdrawalJobStore } from './sqlite_withdrawal_job_store.js';

describe('SqliteWithdrawalJobStore', () => {
  let dir: string;
  let dbPath: string;
  let portal: WithdrawalPortalContext;

  const cursor = (blockNumber: number, checkpointNumber = blockNumber): DiscoveryCursor => ({
    checkpointNumber: CheckpointNumber(checkpointNumber),
    blockNumber: BlockNumber(blockNumber),
    blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
  });

  const newJob = (
    opts: { portal?: WithdrawalPortalContext; txHash?: TxHash; checkpointNumber?: number; blockNumber?: number } = {},
  ): NewWithdrawalJob => ({
    portal: opts.portal ?? portal,
    tx: {
      epochNumber: EpochNumber(1),
      checkpointNumber: CheckpointNumber(opts.checkpointNumber ?? 5),
      blockNumber: BlockNumber(opts.blockNumber ?? 10),
      txHash: opts.txHash ?? TxHash.random(),
    },
    message: {
      content: Fr.random(),
      executor: EthAddress.random(),
      userPayloadHash: Fr.random(),
      relayerTip: 100n,
      proverTip: 10n,
      withdrawalIndex: 0,
      messageIndexInTx: 0,
      messageHash: Fr.random(),
    },
  });

  const openDb = (): Promise<Database> =>
    // eslint-disable-next-line import-x/no-named-as-default-member
    open({ filename: dbPath, driver: sqlite3Driver.Database });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-wjs-'));
    dbPath = path.join(dir, 'state.sqlite3');
    portal = {
      l1Portal: EthAddress.random(),
      l2Portal: await AztecAddress.random(),
      token: EthAddress.random(),
    };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('persists jobs and cursors and reloads them across a reopen', async () => {
    const db = await openDb();
    const store = await SqliteWithdrawalJobStore.create(db, [portal]);
    const txHash = TxHash.random();
    await store.addJobs(cursor(10, 5), [newJob({ txHash })]);
    const [before] = await store.getJobs();
    await db.close();

    const db2 = await openDb();
    const reloaded = await SqliteWithdrawalJobStore.create(db2, [portal]);
    const [after] = await reloaded.getJobs();
    expect(after.id).toBe(before.id);
    expect(after.status).toBe('discovered');
    expect(after.message.content.equals(before.message.content)).toBe(true);
    expect(after.message.messageHash.equals(before.message.messageHash)).toBe(true);
    expect(after.message.messageIndexInTx).toBe(before.message.messageIndexInTx);
    expect(after.tx.txHash.equals(txHash)).toBe(true);
    expect(after.portal.l1Portal.equals(portal.l1Portal)).toBe(true);
    expect(await reloaded.getCursor()).toMatchObject({ checkpointNumber: 5, blockNumber: 10 });
    await db2.close();
  });

  it('normalizes built statuses to discovered on load and keeps failed tombstones', async () => {
    const db = await openDb();
    const store = await SqliteWithdrawalJobStore.create(db, [portal]);
    await store.addJobs(cursor(10, 5), [newJob({ txHash: TxHash.random() }), newJob({ txHash: TxHash.random() })]);
    const [provenSeed, failedSeed] = await store.getJobs();
    // Promote one to proven (build artifacts are not persisted) and tombstone the other.
    await store.updateJobs([
      {
        ...provenSeed,
        status: 'proven',
        portalCalldata: '0xdead',
        message: { ...provenSeed.message, leafId: 1n },
      } as any,
      { ...failedSeed, status: 'failed', failureReason: 'non-compliant' } as WithdrawalJob,
    ]);
    await db.close();

    const db2 = await openDb();
    const reloaded = await SqliteWithdrawalJobStore.create(db2, [portal]);
    const jobs = await reloaded.getJobs();
    const proven = jobs.find(j => j.id === provenSeed.id)!;
    const failed = jobs.find(j => j.id === failedSeed.id)!;
    expect(proven.status).toBe('discovered');
    // The build artifact did not survive.
    expect((proven as any).portalCalldata).toBeUndefined();
    expect(failed.status).toBe('failed');
    expect((failed as any).failureReason).toBe('non-compliant');
    await db2.close();
  });

  it('skips rows for a portal that is no longer configured', async () => {
    const other: WithdrawalPortalContext = {
      l1Portal: EthAddress.random(),
      l2Portal: await AztecAddress.random(),
      token: EthAddress.random(),
    };
    const db = await openDb();
    const store = await SqliteWithdrawalJobStore.create(db, [portal, other]);
    await store.addJobs(cursor(10, 5), [
      newJob({ portal, txHash: TxHash.random() }),
      newJob({ portal: other, txHash: TxHash.random() }),
    ]);
    await db.close();

    // Reopen configured for `portal` only: the `other` job is skipped, the cursor survives.
    const db2 = await openDb();
    const reloaded = await SqliteWithdrawalJobStore.create(db2, [portal]);
    const jobs = await reloaded.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].portal.l1Portal.equals(portal.l1Portal)).toBe(true);
    expect(await reloaded.getCursor()).toMatchObject({ checkpointNumber: 5 });
    await db2.close();
  });

  it('prunes jobs and cursor history past the surviving block atomically', async () => {
    const db = await openDb();
    const store = await SqliteWithdrawalJobStore.create(db, [portal]);
    await store.addJobs(cursor(10, 5), [newJob({ checkpointNumber: 5, blockNumber: 10 })]);
    await store.addJobs(cursor(20, 10), [newJob({ checkpointNumber: 10, blockNumber: 20 })]);

    // The re-org kept the chain up to block 15. No cursor is synthesized for the pruned range.
    await store.pruneJobs({ blockNumber: BlockNumber(15) });

    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].tx.checkpointNumber).toBe(5);
    expect(await store.getCursor()).toMatchObject({ checkpointNumber: 5, blockNumber: 10 });
    await db.close();

    // The rollback persisted: a reopen sees the pruned state.
    const db2 = await openDb();
    const reloaded = await SqliteWithdrawalJobStore.create(db2, [portal]);
    expect(await reloaded.getJobs()).toHaveLength(1);
    expect((await reloaded.getCursors()).map(c => c.checkpointNumber)).toEqual([5]);
    await db2.close();
  });

  it('drops an old-shape withdrawal_jobs table on open', async () => {
    const db = await openDb();
    // Simulate the earlier lease-based schema.
    await db.exec(`
      CREATE TABLE withdrawal_jobs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        leased_by TEXT,
        lease_expires_at TEXT
      );
      INSERT INTO withdrawal_jobs (id, status) VALUES ('stale', 'queued');
    `);

    const store = await SqliteWithdrawalJobStore.create(db, [portal]);
    // The old row is gone and the new schema accepts a real job.
    expect(await store.getJobs()).toHaveLength(0);
    await store.addJobs(cursor(10, 5), [newJob({ txHash: TxHash.random() })]);
    expect(await store.getJobs()).toHaveLength(1);
    await db.close();
  });

  it('drops a withdrawal_jobs table missing the message_index_in_tx column on open', async () => {
    const db = await openDb();
    // A prior shape on this branch that predates the message_index_in_tx column.
    await db.exec(`
      CREATE TABLE withdrawal_jobs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL
      );
      INSERT INTO withdrawal_jobs (id, status) VALUES ('stale', 'discovered');
    `);

    const store = await SqliteWithdrawalJobStore.create(db, [portal]);
    expect(await store.getJobs()).toHaveLength(0);
    await store.addJobs(cursor(10, 5), [newJob({ txHash: TxHash.random() })]);
    expect(await store.getJobs()).toHaveLength(1);
    await db.close();
  });

  it('keeps pending and terminal jobs from the policy schema isolated from new jobs', async () => {
    const db = await openDb();
    const txHash = TxHash.random();
    const content = Fr.random();
    const messageHash = Fr.random();
    await db.exec(`
      CREATE TABLE withdrawal_jobs (
        id TEXT PRIMARY KEY, portal_id TEXT NOT NULL, epoch_number INTEGER NOT NULL,
        checkpoint_number INTEGER NOT NULL, block_number INTEGER NOT NULL, tx_hash TEXT NOT NULL,
        content TEXT NOT NULL, operation_selector TEXT NOT NULL, l1_recipient TEXT NOT NULL,
        processor_tip TEXT NOT NULL, prover_tip TEXT NOT NULL, policy_data TEXT NOT NULL,
        withdrawal_index INTEGER NOT NULL, message_index_in_tx INTEGER NOT NULL, message_hash TEXT NOT NULL,
        status TEXT NOT NULL, retries INTEGER NOT NULL, failure_reason TEXT, updated_at INTEGER NOT NULL
      );
    `);
    const insertLegacyJob = async (id: string, status: string) =>
      await db.run(
        `INSERT INTO withdrawal_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        portal.l1Portal.toString(),
        4,
        8,
        12,
        txHash.toString(),
        content.toString(),
        '0x12345678',
        EthAddress.random().toString(),
        '100',
        '10',
        '0x',
        2,
        3,
        messageHash.toString(),
        status,
        5,
        status === 'failed' ? 'non-compliant' : null,
        99,
      );
    await insertLegacyJob('pending', 'retrying');
    await insertLegacyJob('terminal', 'failed');

    const store = await SqliteWithdrawalJobStore.create(db, [portal]);
    expect(await store.getJobs()).toHaveLength(0);

    await store.addJobs(cursor(10, 5), [newJob({ txHash: TxHash.random() })]);
    const [job] = await store.getJobs();
    expect(job.status).toBe('discovered');

    const legacyRows = await db.all<Array<{ id: string; status: string }>>(
      'SELECT id, status FROM withdrawal_jobs_legacy_v1 ORDER BY id',
    );
    expect(legacyRows).toEqual([
      { id: 'pending', status: 'retrying' },
      { id: 'terminal', status: 'failed' },
    ]);
    const currentRows = await db.all<Array<{ id: string }>>('SELECT id FROM withdrawal_jobs');
    expect(currentRows).toEqual([{ id: job.id }]);
    await db.close();
  });
});
