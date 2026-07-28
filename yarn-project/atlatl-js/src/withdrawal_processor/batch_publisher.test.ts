import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Hex } from 'viem';

import { QueuedL1TxUtils } from '../queued_l1_tx_utils.js';
import type { SubsidyModel } from '../subsidy_model.js';
import { BatchPublisher } from './batch_publisher.js';
import { CandidateWithdrawalJob, DiscoveryCursor, PortalConfig, PortalContext } from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';

const MAX_RETRIES = 3;
const DEFERRAL_BACKOFF_MS = 30_000;

const cursor = (blockNumber: number, checkpointNumber = blockNumber): DiscoveryCursor => ({
  checkpointNumber: CheckpointNumber(checkpointNumber),
  blockNumber: BlockNumber(blockNumber),
  blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
});

describe('BatchPublisher', () => {
  let store: InMemoryWithdrawalJobStore;
  let context: PortalContext;
  let simulateAllowingSkip: jest.Mock<() => Promise<void>>;
  let sendAndMonitorTransaction: jest.Mock<() => Promise<unknown>>;
  let hasMessageBeenConsumedAtEpoch: jest.Mock<() => Promise<boolean>>;
  let onError: jest.Mock<(error: unknown) => void>;
  let publisher: BatchPublisher;

  const floors = { perOp: 0n, batch: 0n };

  // A candidate job not backed by the store (for the stale path).
  const detachedCandidate = (leafId: bigint): CandidateWithdrawalJob => ({
    status: 'candidate',
    id: `detached:${leafId}`,
    portal: context,
    tx: {
      epochNumber: EpochNumber(1),
      checkpointNumber: CheckpointNumber(3),
      blockNumber: BlockNumber(10),
      txHash: TxHash.random(),
    },
    message: {
      content: Fr.random(),
      operationSelector: '0x12345678',
      l1Recipient: EthAddress.random(),
      processorTip: 300_000n,
      proverTip: 10n,
      policyData: '0x',
      withdrawalIndex: 0,
      messageHash: Fr.random(),
      messageIndexInTx: 0,
      leafId,
      membershipWitness: { leafIndex: 0n, siblingPath: { pathSize: 10 } } as any,
    },
    processData: '0xabcd',
    updatedAt: 0,
    retries: 0,
  });

  // A candidate job that actually lives in the store, so isBatchStale sees it as current.
  const seedCandidate = async (leafId: bigint): Promise<CandidateWithdrawalJob> => {
    await store.addJobs(cursor(10), [
      {
        portal: context,
        tx: detachedCandidate(leafId).tx,
        message: {
          content: Fr.random(),
          operationSelector: '0x12345678',
          l1Recipient: EthAddress.random(),
          processorTip: 300_000n,
          proverTip: 10n,
          policyData: '0x',
          withdrawalIndex: 0,
          messageHash: Fr.random(),
          messageIndexInTx: 0,
        },
      },
    ]);
    const [discovered] = (await store.getJobs()).slice(-1);
    const job = {
      ...discovered,
      status: 'candidate',
      processData: '0xabcd',
      message: {
        ...discovered.message,
        leafId,
        membershipWitness: { leafIndex: 0n, siblingPath: { pathSize: 10 } } as any,
      },
    } as CandidateWithdrawalJob;
    await store.updateJobs([job]);
    return job;
  };

  const publish = (batch: CandidateWithdrawalJob[], pinnedFloors = floors) =>
    (publisher as any).publishBatch(batch, pinnedFloors);

  beforeEach(async () => {
    store = new InMemoryWithdrawalJobStore();
    context = {
      l1Portal: EthAddress.random(),
      l2Portal: await AztecAddress.random(),
      token: EthAddress.random(),
      subsidyManager: EthAddress.random(),
    };
    simulateAllowingSkip = jest.fn(() => Promise.resolve());
    sendAndMonitorTransaction = jest.fn(() => Promise.resolve({}));
    hasMessageBeenConsumedAtEpoch = jest.fn(() => Promise.resolve(false));
    onError = jest.fn();

    publisher = new BatchPublisher({
      store,
      pool: {
        getContract: () => ({ simulate: { processWithdrawalsAllowingSkip: simulateAllowingSkip } }),
        address: EthAddress.random(),
      } as any,
      outbox: {
        hasMessageBeenConsumedAtEpoch: (...args: any[]) => (hasMessageBeenConsumedAtEpoch as any)(...args),
      } as any,
      portals: [],
      allowSkip: true,
      l1TxUtils: {
        getSenderAddress: () => EthAddress.random(),
        sendAndMonitorTransaction: (...args: any[]) => (sendAndMonitorTransaction as any)(...args),
      } as any,
      maxRetries: MAX_RETRIES,
      deferralBackoffMs: DEFERRAL_BACKOFF_MS,
      onError,
    });
  });

  const makePinnedPublisher = (
    maxGasPriceWei: bigint | undefined,
    maxPriorityFeeWei: bigint | undefined,
    network = { maxFeePerGas: 10n, maxPriorityFeePerGas: 5n },
  ) => {
    const subsidyModel: SubsidyModel = {
      quoteBatch: () => ({ subsidy: 0n }),
      getMaxGasPriceWei: () => Promise.resolve(maxGasPriceWei),
      getMaxPriorityFeeWei: () => Promise.resolve(maxPriorityFeeWei),
    };
    const signer = jest.fn(() => Promise.resolve({ r: '0x0' as Hex, s: '0x0' as Hex, v: 27n })) as any;
    const l1TxUtils = new QueuedL1TxUtils(
      {} as any,
      EthAddress.random(),
      signer,
      undefined,
      undefined,
      {},
      false,
      undefined,
    );
    jest.spyOn(l1TxUtils, 'getGasPrice').mockResolvedValue(network as any);
    const sendWithGasPrice = jest
      .spyOn(l1TxUtils, 'sendAndMonitorTransactionWithGasPrice')
      .mockResolvedValue({ receipt: {}, state: {} } as any);
    const portal: PortalConfig = {
      context,
      adaptor: { decodeMessages: () => [], buildProcessData: () => ({ status: 'error' }) },
      subsidyModel,
    };
    const pinnedPublisher = new BatchPublisher({
      store,
      pool: { getContract: () => ({}), address: EthAddress.random() } as any,
      outbox: {} as any,
      portals: [portal],
      allowSkip: true,
      l1TxUtils,
      maxRetries: MAX_RETRIES,
      deferralBackoffMs: DEFERRAL_BACKOFF_MS,
    });
    return { pinnedPublisher, sendWithGasPrice };
  };

  it('pins at the model gas ceiling and clamps the tip to its reimbursement cap', async () => {
    const { pinnedPublisher, sendWithGasPrice } = makePinnedPublisher(50n, 2n);
    const request = { to: EthAddress.random().toString(), data: '0x' as Hex };

    await (pinnedPublisher as any).send(request, context.l1Portal);

    expect(sendWithGasPrice).toHaveBeenCalledWith(request, undefined, {
      maxFeePerGas: 50n,
      maxPriorityFeePerGas: 2n,
    });
  });

  it('never pins below the network estimate', async () => {
    const { pinnedPublisher, sendWithGasPrice } = makePinnedPublisher(5n, undefined);
    const request = { to: EthAddress.random().toString(), data: '0x' as Hex };

    await (pinnedPublisher as any).send(request, context.l1Portal);

    expect(sendWithGasPrice).toHaveBeenCalledWith(request, undefined, {
      maxFeePerGas: 10n,
      maxPriorityFeePerGas: 5n,
    });
  });

  it('skips a stale batch before simulating or sending', async () => {
    await publish([detachedCandidate(1n)]);

    expect(simulateAllowingSkip).not.toHaveBeenCalled();
    expect(sendAndMonitorTransaction).not.toHaveBeenCalled();
  });

  it('returns a stale batch survivor to proven with no backoff, ready for the next poll', async () => {
    const survivor = await seedCandidate(1n);
    // The batch also carries a job no longer in the store (dropped by a re-org), so the batch reads as stale.
    await publish([survivor, detachedCandidate(2n)]);

    expect(simulateAllowingSkip).not.toHaveBeenCalled();
    // Staleness is structural, not a price decline: the survivor is immediately eligible, not backed off.
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('proven');
    expect(reconciled.retries).toBe(0);
    expect(reconciled.deferredUntil).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it('simulates and sends a current, profitable batch', async () => {
    const job = await seedCandidate(1n);
    hasMessageBeenConsumedAtEpoch.mockResolvedValue(true); // the send consumed the message

    await publish([job]);

    expect(simulateAllowingSkip).toHaveBeenCalledTimes(1);
    expect(sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
    // Reconciliation deletes the consumed job.
    expect(await store.getJobs()).toHaveLength(0);
  });

  it('pins the floors into the simulated and broadcast Pool call', async () => {
    const job = await seedCandidate(1n);
    const pinned = { perOp: 5n, batch: 250_000n };
    hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);

    await publish([job], pinned);

    expect(simulateAllowingSkip).toHaveBeenCalledTimes(1);
    // args = [portal, subsidyManager, withdrawals, floors]; the pinned floors are the on-chain revert threshold.
    const simulatedFloors = (simulateAllowingSkip.mock.calls[0] as any)[0][3];
    expect(simulatedFloors).toEqual(pinned);
    expect(sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
  });

  it('defers a batch drained below its floor: the simulated revert costs no gas and no retry budget', async () => {
    const job = await seedCandidate(1n);
    // The subsidy was drained between selection and now, so the pinned-floor call reverts in simulation.
    simulateAllowingSkip.mockRejectedValueOnce(new Error('Pool__BatchProcessorRewardBelowFloor()'));

    await publish([job], { perOp: 0n, batch: 250_000n });

    expect(sendAndMonitorTransaction).not.toHaveBeenCalled();
    // An economic decline is a deliberate skip, not a failure: the job returns to 'proven' with its budget intact
    // and a backoff stamped, so it is re-priced later rather than counted toward the give-up budget.
    expect(onError).not.toHaveBeenCalled();
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('proven');
    expect(reconciled.retries).toBe(0);
    expect(reconciled.deferredUntil).toBeGreaterThan(Date.now());
  });

  it('detects a floor revert nested in the error cause chain', async () => {
    const job = await seedCandidate(1n);
    // Viem wraps the decoded revert: the name only appears on an inner cause.
    const inner = Object.assign(new Error('execution reverted'), {
      data: { errorName: 'Pool__BatchProcessorRewardBelowFloor' },
    });
    simulateAllowingSkip.mockRejectedValueOnce(Object.assign(new Error('simulation failed'), { cause: inner }));

    await publish([job], { perOp: 0n, batch: 250_000n });

    expect(onError).not.toHaveBeenCalled();
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('proven');
  });

  it('still burns retry budget on a non-floor simulation revert', async () => {
    const job = await seedCandidate(1n);
    simulateAllowingSkip.mockRejectedValueOnce(new Error('Pool__PortalContextMismatch()'));

    await publish([job]);

    expect(sendAndMonitorTransaction).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('retrying');
    expect(reconciled.retries).toBe(1);
  });

  it('tombstones a job that has exhausted its submission retry budget on a genuine send failure', async () => {
    const seeded = await seedCandidate(1n);
    // At the retry cap; a real send failure (not a profitability skip) is what spends the last of the budget.
    const job = { ...seeded, retries: MAX_RETRIES } as CandidateWithdrawalJob;
    await store.updateJobs([job]);
    sendAndMonitorTransaction.mockRejectedValueOnce(new Error('tx failed'));

    await publish([job]);

    // Reported twice: once for the send failure, once for the resulting tombstone.
    expect(onError).toHaveBeenCalledTimes(2);
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('failed');
    expect((reconciled as any).failureReason).toMatch(/submission retries/);
  });

  it('reconciles a mixed batch: consumed jobs deleted, the rest marked retrying', async () => {
    const consumed = await seedCandidate(1n);
    const pending = await seedCandidate(2n);
    const consumedByLeaf = new Set([1n]);
    hasMessageBeenConsumedAtEpoch.mockImplementation((...args: any[]) => Promise.resolve(consumedByLeaf.has(args[1])));

    await publish([consumed, pending]);

    expect(sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
    const remaining = await store.getJobs();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(pending.id);
    expect(remaining[0].status).toBe('retrying');
  });

  it('recovers from a failed send: reports the error, marks jobs retrying, and still publishes the next batch', async () => {
    const first = await seedCandidate(1n);
    sendAndMonitorTransaction.mockRejectedValueOnce(new Error('tx failed'));

    await publish([first]);

    expect(onError).toHaveBeenCalledTimes(1);
    const afterFailure = await store.getJobs();
    expect(afterFailure).toHaveLength(1);
    expect(afterFailure[0].status).toBe('retrying');

    // A later batch still publishes: the failure did not wedge the publisher.
    const second = await seedCandidate(2n);
    hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);
    await publish([second]);

    expect(sendAndMonitorTransaction).toHaveBeenCalledTimes(2);
  });

  it('a failing batch does not wedge the serial publish queue', async () => {
    publisher.start();
    sendAndMonitorTransaction.mockRejectedValueOnce(new Error('boom'));
    const a = await seedCandidate(1n);
    const b = await seedCandidate(2n);

    publisher.addBatch([a], floors);
    publisher.addBatch([b], floors);
    // Drain by enqueuing a trailing no-op behind both batches.
    await (publisher as any).publishQueue.put(() => {});

    expect(sendAndMonitorTransaction).toHaveBeenCalledTimes(2);
    await publisher.stop();
  });
});
