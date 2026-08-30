import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import type { DiscoveryCursor, PortalContext, WithdrawalJob } from '@oxide/atlatl-oxide/types.js';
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
  let portal: PortalContext;

  const cursor = (blockNumber: number, checkpointNumber = blockNumber): DiscoveryCursor => ({
    checkpointNumber: CheckpointNumber(checkpointNumber),
    blockNumber: BlockNumber(blockNumber),
    blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
  });

  const newJob = (
    opts: { portal?: PortalContext; txHash?: TxHash; checkpointNumber?: number; blockNumber?: number } = {},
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
      recipient: EthAddress.random(),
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
    await store.addJobs(cursor(10, 5), [
      newJob({ txHash: TxHash.random() }),
      newJob({ txHash: TxHash.random() }),
      newJob({ txHash: TxHash.random() }),
    ]);
    const [provenSeed, failedSeed, unqualifiedSeed] = await store.getJobs();
    // Promote one to proven, tombstone one, and park one under the current policy.
    await store.updateJobs([
      { ...provenSeed, status: 'proven', processData: '0xdead', message: { ...provenSeed.message, leafId: 1n } } as any,
      { ...failedSeed, status: 'failed', failureReason: 'non-compliant' } as WithdrawalJob,
      { ...unqualifiedSeed, status: 'unqualified' } as WithdrawalJob,
    ]);
    await db.close();

    const db2 = await openDb();
    const reloaded = await SqliteWithdrawalJobStore.create(db2, [portal]);
    const jobs = await reloaded.getJobs();
    const proven = jobs.find(j => j.id === provenSeed.id)!;
    const failed = jobs.find(j => j.id === failedSeed.id)!;
    const unqualified = jobs.find(j => j.id === unqualifiedSeed.id)!;
    expect(proven.status).toBe('discovered');
    // The build artifact did not survive.
    expect((proven as any).processData).toBeUndefined();
    expect(failed.status).toBe('failed');
    expect((failed as any).failureReason).toBe('non-compliant');
    expect(unqualified.status).toBe('discovered');
    await db2.close();
  });

  it('skips rows for a portal that is no longer configured', async () => {
    const other: PortalContext = {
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

  it('clears immediate-parent jobs and cursors so discovery replays after the selector schema is removed', async () => {
    const db = await openDb();
    await db.exec(`
      CREATE TABLE withdrawal_jobs (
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
        operation_selector TEXT NOT NULL,
        status TEXT NOT NULL,
        retries INTEGER NOT NULL,
        failure_reason TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE withdrawal_discovery_cursors (
        checkpoint_number INTEGER PRIMARY KEY,
        block_number INTEGER NOT NULL,
        block_hash TEXT NOT NULL
      );
      INSERT INTO withdrawal_jobs (
        id, portal_id, epoch_number, checkpoint_number, block_number, tx_hash, content, l1_recipient,
        processor_tip, prover_tip, withdrawal_index, message_index_in_tx, message_hash, operation_selector,
        status, retries, updated_at
      ) VALUES ('stale', 'portal', 1, 5, 10, 'tx', 'content', 'recipient', '100', '10', 0, 0, 'hash', '0x1', 'discovered', 0, 0);
      INSERT INTO withdrawal_discovery_cursors (checkpoint_number, block_number, block_hash) VALUES (5, 10, '0xabc');
    `);

    const store = await SqliteWithdrawalJobStore.create(db, [portal]);

    expect(await store.getJobs()).toHaveLength(0);
    expect(await store.getCursor()).toBeUndefined();
    await store.addJobs(cursor(10, 5), [newJob({ txHash: TxHash.random() })]);
    expect(await store.getJobs()).toHaveLength(1);
    expect(await store.getCursor()).toMatchObject({ checkpointNumber: 5, blockNumber: 10 });
    await db.close();
  });
});
