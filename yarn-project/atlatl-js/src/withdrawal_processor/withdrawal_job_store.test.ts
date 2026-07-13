import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { beforeEach, describe, expect, it } from '@jest/globals';

import { DecodedMessage, PortalContext } from './types.js';
import { InMemoryWithdrawalJobStore, NewWithdrawalJob } from './withdrawal_job_store.js';

describe('InMemoryWithdrawalJobStore', () => {
  let store: InMemoryWithdrawalJobStore;
  let portal: PortalContext;
  let otherPortal: PortalContext;

  const makePortal = async (): Promise<PortalContext> => ({
    l1Portal: EthAddress.random(),
    l2Portal: await AztecAddress.random(),
    token: EthAddress.random(),
    subsidyManager: EthAddress.random(),
  });

  const message = (withdrawalIndex: number): DecodedMessage & { messageHash: Fr } => ({
    content: Fr.random(),
    operationSelector: '0x12345678',
    l1Recipient: EthAddress.random(),
    processorTip: 100n,
    proverTip: 10n,
    policyData: '0x',
    withdrawalIndex,
    messageHash: Fr.random(),
  });

  // A job is keyed by (l1Portal, txHash, withdrawalIndex); vary those to produce distinct or colliding ids.
  const job = (
    opts: {
      portal?: PortalContext;
      blockNumber?: number;
      txHash?: TxHash;
      withdrawalIndex?: number;
    } = {},
  ): NewWithdrawalJob => {
    const blockNumber = opts.blockNumber ?? 1;
    return {
      portal: opts.portal ?? portal,
      tx: {
        epochNumber: EpochNumber(0),
        checkpointNumber: CheckpointNumber(1000),
        blockNumber: BlockNumber(blockNumber),
        txHash: opts.txHash ?? TxHash.random(),
      },
      message: message(opts.withdrawalIndex ?? 0),
    };
  };

  beforeEach(async () => {
    store = new InMemoryWithdrawalJobStore();
    portal = await makePortal();
    otherPortal = await makePortal();
  });

  it('adds jobs as discovered and derives a stable id from portal, tx and withdrawal index', async () => {
    await store.addJobs([job()]);

    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe('discovered');
    expect(jobs[0].id).toBeDefined();
    expect(jobs[0].retries).toBe(0);
  });

  it('throws when adding a job whose id already exists', async () => {
    const txHash = TxHash.random();
    await store.addJobs([job({ txHash, withdrawalIndex: 0 })]);

    await expect(store.addJobs([job({ txHash, withdrawalIndex: 0 })], /* throwIfExists */ true)).rejects.toThrow(
      /already exist/,
    );
    // The failed add is atomic: the store is unchanged.
    expect(await store.getJobs()).toHaveLength(1);
  });

  it('throws when a single add batch contains two jobs with the same id', async () => {
    const txHash = TxHash.random();
    await expect(
      store.addJobs([job({ txHash, withdrawalIndex: 0 }), job({ txHash, withdrawalIndex: 0 })], true),
    ).rejects.toThrow(/[Dd]uplicate/);
  });

  it('treats different withdrawal indices in the same tx as distinct jobs', async () => {
    const txHash = TxHash.random();
    await store.addJobs([job({ txHash, withdrawalIndex: 0 }), job({ txHash, withdrawalIndex: 1 })], true);

    expect(await store.getJobs()).toHaveLength(2);
  });

  it('filters getJobs by portal, status and block range', async () => {
    await store.addJobs([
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
    await store.addJobs([job()]);
    const [stored] = await store.getJobs();

    await store.updateJobs([{ ...stored, status: 'proven' } as any]);
    expect((await store.getJobs())[0].status).toBe('proven');

    // A stale update for a deleted job is silently ignored.
    await store.deleteJobs(await store.getJobs());
    await store.updateJobs([{ ...stored, status: 'candidate' } as any]);
    expect(await store.getJobs()).toHaveLength(0);
  });

  it('throws on updateJobs with throwIfMissing when a job is absent', async () => {
    await store.addJobs([job()]);
    const [stored] = await store.getJobs();

    await expect(
      store.updateJobs([{ ...stored, id: 'does-not-exist' } as any], /* throwIfMissing */ true),
    ).rejects.toThrow(/not found/);
  });

  it('deletes jobs and throws on throwIfMissing for an absent job', async () => {
    await store.addJobs([job()]);
    const [stored] = await store.getJobs();

    await store.deleteJobs([stored]);
    expect(await store.getJobs()).toHaveLength(0);

    await expect(store.deleteJobs([stored], /* throwIfMissing */ true)).rejects.toThrow(/not found/);
  });
});
