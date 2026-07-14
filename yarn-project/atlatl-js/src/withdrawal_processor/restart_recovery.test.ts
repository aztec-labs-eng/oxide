import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { resolveResumeCursor } from './restart_recovery.js';
import { DiscoveryCursor, PortalContext } from './types.js';
import { InMemoryWithdrawalJobStore, NewWithdrawalJob } from './withdrawal_job_store.js';

// A node stub whose getBlock returns a block with a matching hash only for the heights registered as canonical.
function makeNode(canonical: Map<number, string>) {
  return {
    getBlock: jest.fn((n: BlockNumber) => {
      const hash = canonical.get(n);
      return Promise.resolve(
        hash === undefined ? undefined : { hash: () => Promise.resolve({ toString: () => hash }) },
      );
    }),
  };
}

describe('resolveResumeCursor', () => {
  let store: InMemoryWithdrawalJobStore;
  let portal: PortalContext;

  const hashOf = (blockNumber: number) => `0x${blockNumber.toString(16).padStart(64, '0')}`;

  const cursor = (blockNumber: number, checkpointNumber: number): DiscoveryCursor => ({
    checkpointNumber: CheckpointNumber(checkpointNumber),
    blockNumber: BlockNumber(blockNumber),
    blockHash: hashOf(blockNumber),
  });

  const job = (blockNumber: number, checkpointNumber: number): NewWithdrawalJob => ({
    portal,
    tx: {
      epochNumber: EpochNumber(0),
      checkpointNumber: CheckpointNumber(checkpointNumber),
      blockNumber: BlockNumber(blockNumber),
      txHash: TxHash.random(),
    },
    message: {
      content: Fr.random(),
      operationSelector: '0x12345678',
      l1Recipient: EthAddress.random(),
      processorTip: 100n,
      proverTip: 10n,
      policyData: '0x',
      withdrawalIndex: 0,
      messageHash: Fr.random(),
      messageIndexInTx: 0,
    },
  });

  beforeEach(async () => {
    store = new InMemoryWithdrawalJobStore();
    portal = {
      l1Portal: EthAddress.random(),
      l2Portal: await AztecAddress.random(),
      token: EthAddress.random(),
      subsidyManager: EthAddress.random(),
    };
  });

  it('returns undefined on a fresh store', async () => {
    const node = makeNode(new Map());
    expect(await resolveResumeCursor(store, node as any)).toBeUndefined();
  });

  it('resumes from the newest cursor when it matches the canonical chain', async () => {
    await store.addJobs(cursor(10, 1), [job(10, 1)]);
    await store.addJobs(cursor(20, 2), [job(20, 2)]);
    const node = makeNode(
      new Map([
        [10, hashOf(10)],
        [20, hashOf(20)],
      ]),
    );

    const resumed = await resolveResumeCursor(store, node as any);

    expect(resumed).toMatchObject({ checkpointNumber: 2, blockNumber: 20 });
    // Nothing pruned: both jobs survive.
    expect(await store.getJobs()).toHaveLength(2);
  });

  it('walks back to the newest matching cursor and prunes orphaned jobs on a downtime re-org', async () => {
    await store.addJobs(cursor(10, 1), [job(10, 1)]);
    await store.addJobs(cursor(20, 2), [job(20, 2)]);
    // Block 20 re-orged to a different hash; block 10 is still canonical.
    const node = makeNode(
      new Map([
        [10, hashOf(10)],
        [20, hashOf(999)],
      ]),
    );

    const resumed = await resolveResumeCursor(store, node as any);

    expect(resumed).toMatchObject({ checkpointNumber: 1, blockNumber: 10 });
    // The checkpoint-2 job was orphaned and pruned; the checkpoint-1 job remains.
    const jobs = await store.getJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].tx.checkpointNumber).toBe(1);
    // History rolled back to the matched cursor.
    expect(await store.getCursor()).toMatchObject({ checkpointNumber: 1 });
  });

  it('throws without touching the store when no cursor matches the chain', async () => {
    await store.addJobs(cursor(10, 1), [job(10, 1)]);
    await store.addJobs(cursor(20, 2), [job(20, 2)]);
    // No height is canonical: the store likely belongs to a different chain or node.
    const node = makeNode(new Map());

    await expect(resolveResumeCursor(store, node as any)).rejects.toThrow(/different chain or node/);

    // Nothing was pruned: both jobs and both cursors survive untouched.
    expect(await store.getJobs()).toHaveLength(2);
    expect(await store.getCursors()).toHaveLength(2);
  });
});
