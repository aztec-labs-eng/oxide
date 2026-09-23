import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { beforeEach, describe, expect, it } from '@jest/globals';

import { DiscoveredMessage, DiscoveryCursor, PortalContext } from './types.js';
import { InMemoryWithdrawalJobStore, MAX_CURSOR_HISTORY, NewWithdrawalJob } from './withdrawal_job_store.js';

describe('InMemoryWithdrawalJobStore', () => {
  let store: InMemoryWithdrawalJobStore;
  let portal: PortalContext;
  let otherPortal: PortalContext;

  const makePortal = async (): Promise<PortalContext> => ({
    l1Portal: EthAddress.random(),
    l2Portal: await AztecAddress.random(),
    token: EthAddress.random(),
  });

  const message = (withdrawalIndex: number): DiscoveredMessage => ({
    content: Fr.random(),
    executor: EthAddress.random(),
    userPayloadHash: Fr.random(),
    recipient: EthAddress.random(),
    relayerTip: 100n,
    fpcBeneficiary: EthAddress.ZERO,
    fpcCut: 0n,
    proverTip: 10n,
    withdrawalIndex,
    messageHash: Fr.random(),
    messageIndexInTx: 0,
  });

  // A job is keyed by (l1Portal, txHash, withdrawalIndex); vary those to produce distinct or colliding ids.
  const job = (
    opts: {
      portal?: PortalContext;
      blockNumber?: number;
      checkpointNumber?: number;
      txHash?: TxHash;
      withdrawalIndex?: number;
    } = {},
  ): NewWithdrawalJob => {
    const blockNumber = opts.blockNumber ?? 1;
    return {
      portal: opts.portal ?? portal,
      tx: {
        epochNumber: EpochNumber(0),
        checkpointNumber: CheckpointNumber(opts.checkpointNumber ?? 1000),
        blockNumber: BlockNumber(blockNumber),
        txHash: opts.txHash ?? TxHash.random(),
      },
      message: message(opts.withdrawalIndex ?? 0),
    };
  };

  // A discovery cursor whose checkpoint number tracks its block number, so successive cursors are monotonic.
  const cursor = (blockNumber: number, checkpointNumber = blockNumber): DiscoveryCursor => ({
    checkpointNumber: CheckpointNumber(checkpointNumber),
    blockNumber: BlockNumber(blockNumber),
    blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
  });

  beforeEach(async () => {
    store = new InMemoryWithdrawalJobStore();
    portal = await makePortal();
    otherPortal = await makePortal();
  });

  it('adds jobs as discovered and derives a stable id from portal, tx and withdrawal index', async () => {
    await store.addJobs(cursor(10), [job()]);

    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe('discovered');
    expect(jobs[0].id).toBeDefined();
    expect(jobs[0].retries).toBe(0);
  });

  it('throws when adding a job whose id already exists', async () => {
    const txHash = TxHash.random();
    await store.addJobs(cursor(10), [job({ txHash, withdrawalIndex: 0 })]);

    await expect(
      store.addJobs(cursor(10), [job({ txHash, withdrawalIndex: 0 })], /* throwIfExists */ true),
    ).rejects.toThrow(/already exist/);
    // The failed add is atomic: the store is unchanged.
    expect(await store.getJobs()).toHaveLength(1);
  });

  it('throws when a single add batch contains two jobs with the same id', async () => {
    const txHash = TxHash.random();
    await expect(
      store.addJobs(cursor(10), [job({ txHash, withdrawalIndex: 0 }), job({ txHash, withdrawalIndex: 0 })], true),
    ).rejects.toThrow(/[Dd]uplicate/);
  });

  it('treats different withdrawal indices in the same tx as distinct jobs', async () => {
    const txHash = TxHash.random();
    await store.addJobs(cursor(10), [job({ txHash, withdrawalIndex: 0 }), job({ txHash, withdrawalIndex: 1 })], true);

    expect(await store.getJobs()).toHaveLength(2);
  });

  it('filters getJobs by portal, status and block range', async () => {
    await store.addJobs(cursor(10), [
      job({ portal, blockNumber: 5 }),
      job({ portal, blockNumber: 10 }),
      job({ portal: otherPortal, blockNumber: 10 }),
    ]);

    expect(await store.getJobs({ portal: portal.l1Portal })).toHaveLength(2);
    expect(await store.getJobs({ portal: otherPortal.l1Portal })).toHaveLength(1);
    expect(await store.getJobs({ statuses: ['discovered'] })).toHaveLength(3);
    expect(await store.getJobs({ statuses: ['proven'] })).toHaveLength(0);
    expect(await store.getJobs({ fromBlock: BlockNumber(6) })).toHaveLength(2);
    expect(await store.getJobs({ toBlock: BlockNumber(9) })).toHaveLength(1);
  });

  it('updates an existing job and skips jobs no longer present', async () => {
    await store.addJobs(cursor(10), [job()]);
    const [stored] = await store.getJobs();

    await store.updateJobs([{ ...stored, status: 'proven' } as any]);
    expect((await store.getJobs())[0].status).toBe('proven');

    // A stale update for a deleted job is silently ignored.
    await store.deleteJobs(await store.getJobs());
    await store.updateJobs([{ ...stored, status: 'candidate' } as any]);
    expect(await store.getJobs()).toHaveLength(0);
  });

  it('throws on updateJobs with throwIfMissing when a job is absent', async () => {
    await store.addJobs(cursor(10), [job()]);
    const [stored] = await store.getJobs();

    await expect(
      store.updateJobs([{ ...stored, id: 'does-not-exist' } as any], /* throwIfMissing */ true),
    ).rejects.toThrow(/not found/);
  });

  it('deletes jobs and throws on throwIfMissing for an absent job', async () => {
    await store.addJobs(cursor(10), [job()]);
    const [stored] = await store.getJobs();

    await store.deleteJobs([stored]);
    expect(await store.getJobs()).toHaveLength(0);

    await expect(store.deleteJobs([stored], /* throwIfMissing */ true)).rejects.toThrow(/not found/);
  });

  it('records the cursor through addJobs, including an empty checkpoint', async () => {
    expect(await store.getCursor()).toBeUndefined();

    await store.addJobs(cursor(50, 5), [job({ blockNumber: 50 })]);
    expect(await store.getCursor()).toMatchObject({ checkpointNumber: 5, blockNumber: 50 });

    // A checkpoint with no withdrawals still records the cursor.
    await store.addJobs(cursor(80, 8), []);
    expect(await store.getCursor()).toMatchObject({ checkpointNumber: 8, blockNumber: 80 });
  });

  it('bounds the cursor history and returns it newest-first', async () => {
    for (let i = 1; i <= MAX_CURSOR_HISTORY + 10; i++) {
      await store.addJobs(cursor(i, i), []);
    }

    const cursors = await store.getCursors();
    expect(cursors).toHaveLength(MAX_CURSOR_HISTORY);
    // Newest first: the most recent checkpoint leads, the oldest retained one trails.
    expect(cursors[0].checkpointNumber).toBe(MAX_CURSOR_HISTORY + 10);
    expect(cursors[cursors.length - 1].checkpointNumber).toBe(11);
    expect(await store.getCursor()).toMatchObject({ checkpointNumber: MAX_CURSOR_HISTORY + 10 });
  });

  it('pruneJobs drops jobs and cursor history past the surviving block', async () => {
    await store.addJobs(cursor(50, 5), [job({ blockNumber: 50, checkpointNumber: 5 })]);
    await store.addJobs(cursor(100, 10), [job({ blockNumber: 100, checkpointNumber: 10 })]);
    expect(await store.getCursor()).toMatchObject({ checkpointNumber: 10 });

    // The re-org kept the chain up to block 90. No cursor is synthesized for the pruned range: coverage of
    // the replacement chain is only claimed once discovery observes it.
    await store.pruneJobs({ blockNumber: BlockNumber(90) });

    expect(await store.getCursor()).toMatchObject({ checkpointNumber: 5, blockNumber: 50 });
    expect(await store.getCursors()).toHaveLength(1);
    const remaining = await store.getJobs();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].tx.blockNumber).toBe(50);
  });

  it('pruneJobs keeps history and does not insert when a retained cursor already sits at the canonical tip', async () => {
    await store.addJobs(cursor(50, 5), [job({ blockNumber: 50, checkpointNumber: 5 })]);
    await store.addJobs(cursor(100, 10), [job({ blockNumber: 100, checkpointNumber: 10 })]);

    // Canonical tip is exactly 5, which is already the latest retained cursor after eviction.
    await store.pruneJobs(cursor(50, 5));

    const cursors = await store.getCursors();
    expect(cursors).toHaveLength(1);
    expect(cursors[0]).toMatchObject({ checkpointNumber: 5, blockNumber: 50 });
    expect(await store.getJobs()).toHaveLength(1);
  });
});
