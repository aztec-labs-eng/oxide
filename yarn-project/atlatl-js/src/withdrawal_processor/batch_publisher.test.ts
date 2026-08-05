import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { PoolAbi } from '@oxide/l1-contracts';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { decodeFunctionData } from 'viem';

import {
  BatchPublisher,
  type BatchSubmissionOptions,
  EXECUTOR_MIN_PAYOUT,
  buildBatchSubmission,
  toWithdrawalRequest,
} from './batch_publisher.js';
import { CandidateWithdrawalJob, DiscoveryCursor, PortalContext } from './types.js';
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
  let simulateProcessWithdrawals: jest.Mock<() => Promise<void>>;
  let sendAndMonitorTransaction: jest.Mock<(...args: any[]) => Promise<unknown>>;
  let hasMessageBeenConsumedAtEpoch: jest.Mock<() => Promise<boolean>>;
  let onError: jest.Mock<(error: unknown) => void>;
  let publisher: BatchPublisher;
  let poolAddress: EthAddress;
  let operationExecutor: EthAddress;
  let senderAddress: EthAddress;

  const wrapped: BatchSubmissionOptions = { allowUnprofitable: false };
  const unwrapped: BatchSubmissionOptions = { allowUnprofitable: true };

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

  const publish = (batch: CandidateWithdrawalJob[], opts = wrapped) => (publisher as any).publishBatch(batch, opts);

  beforeEach(async () => {
    store = new InMemoryWithdrawalJobStore();
    context = {
      l1Portal: EthAddress.random(),
      l2Portal: await AztecAddress.random(),
      token: EthAddress.random(),
      subsidyManager: EthAddress.random(),
    };
    poolAddress = EthAddress.random();
    operationExecutor = EthAddress.random();
    senderAddress = EthAddress.random();
    simulateProcessWithdrawals = jest.fn(() => Promise.resolve());
    sendAndMonitorTransaction = jest.fn(() => Promise.resolve({}));
    hasMessageBeenConsumedAtEpoch = jest.fn(() => Promise.resolve(false));
    onError = jest.fn();

    publisher = new BatchPublisher({
      store,
      pool: {
        getContract: () => ({ simulate: { processWithdrawals: simulateProcessWithdrawals } }),
        address: poolAddress,
      } as any,
      outbox: {
        hasMessageBeenConsumedAtEpoch: (...args: any[]) => (hasMessageBeenConsumedAtEpoch as any)(...args),
      } as any,
      portals: [],
      operationExecutor,
      l1TxUtils: {
        getSenderAddress: () => senderAddress,
        sendAndMonitorTransaction: (...args: any[]) => (sendAndMonitorTransaction as any)(...args),
      } as any,
      maxRetries: MAX_RETRIES,
      deferralBackoffMs: DEFERRAL_BACKOFF_MS,
      onError,
    });
  });

  it('skips a stale batch before simulating or sending', async () => {
    await publish([detachedCandidate(1n)]);

    expect(simulateProcessWithdrawals).not.toHaveBeenCalled();
    expect(sendAndMonitorTransaction).not.toHaveBeenCalled();
  });

  it('returns a stale batch survivor to proven with no backoff, ready for the next poll', async () => {
    const survivor = await seedCandidate(1n);
    // The batch also carries a job no longer in the store (dropped by a re-org), so the batch reads as stale.
    await publish([survivor, detachedCandidate(2n)]);

    expect(simulateProcessWithdrawals).not.toHaveBeenCalled();
    // Staleness is structural, not a price decline: the survivor is immediately eligible, not backed off.
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('proven');
    expect(reconciled.retries).toBe(0);
    expect(reconciled.deferredUntil).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it('submits the default mode through the executor with the payment assertion pinned', async () => {
    const job = await seedCandidate(1n);
    hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);

    await publish([job]);

    // Pre-flight simulation of the Pool call runs as the executor: the real call's in-Pool msg.sender.
    expect(simulateProcessWithdrawals).toHaveBeenCalledTimes(1);
    expect((simulateProcessWithdrawals.mock.calls[0] as any)[1]).toEqual({ account: operationExecutor.toString() });

    // The broadcast targets the executor and wraps the Pool call with the portal token and minPayout = 1.
    expect(sendAndMonitorTransaction).toHaveBeenCalledTimes(1);
    const request = (sendAndMonitorTransaction.mock.calls[0] as any)[0];
    expect(request.to.toLowerCase()).toBe(operationExecutor.toString().toLowerCase());
    const decoded = decodeFunctionData({ abi: [executeAbiEntry], data: request.data });
    expect((decoded.args[0] as string).toLowerCase()).toBe(poolAddress.toString().toLowerCase());
    expect((decoded.args[2] as string).toLowerCase()).toBe(context.token.toString().toLowerCase());
    expect(decoded.args[3]).toBe(EXECUTOR_MIN_PAYOUT);
    // The wrapped calldata is the Pool call itself.
    const inner = decodeFunctionData({ abi: PoolAbi, data: decoded.args[1] as `0x${string}` });
    expect(inner.functionName).toBe('processWithdrawals');
  });

  it('submits allowUnprofitable batches straight to the Pool with the signer simulating', async () => {
    const job = await seedCandidate(1n);
    hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);

    await publish([job], unwrapped);

    expect((simulateProcessWithdrawals.mock.calls[0] as any)[1]).toEqual({ account: senderAddress.toString() });
    const request = (sendAndMonitorTransaction.mock.calls[0] as any)[0];
    expect(request.to.toLowerCase()).toBe(poolAddress.toString().toLowerCase());
    const decoded = decodeFunctionData({ abi: PoolAbi, data: request.data });
    expect(decoded.functionName).toBe('processWithdrawals');
  });

  it('defers a batch the executor refuses to pay for: the simulated revert costs no gas and no retry budget', async () => {
    const job = await seedCandidate(1n);
    // The reward vanished between selection and now, so the wrapper's payment assertion reverts in simulation.
    simulateProcessWithdrawals.mockRejectedValueOnce(new Error('OperationExecutor__InsufficientPayout()'));

    await publish([job]);

    expect(sendAndMonitorTransaction).not.toHaveBeenCalled();
    // An economic decline is a deliberate skip, not a failure: the job returns to 'proven' with its budget intact
    // and a backoff stamped, so it is re-screened later rather than counted toward the give-up budget.
    expect(onError).not.toHaveBeenCalled();
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('proven');
    expect(reconciled.retries).toBe(0);
    expect(reconciled.deferredUntil).toBeGreaterThan(Date.now());
  });

  it('defers a batch whose executor payment assertion fires at submission time', async () => {
    const job = await seedCandidate(1n);
    // The batch was raced: the Pool call succeeds in simulation but the executor's payout check reverts.
    sendAndMonitorTransaction.mockRejectedValueOnce(new Error('OperationExecutor__InsufficientPayout(0, 1)'));

    await publish([job]);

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
      data: { errorName: 'OperationExecutor__InsufficientPayout' },
    });
    simulateProcessWithdrawals.mockRejectedValueOnce(Object.assign(new Error('simulation failed'), { cause: inner }));

    await publish([job]);

    expect(onError).not.toHaveBeenCalled();
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('proven');
  });

  it('still burns retry budget on a non-floor simulation revert', async () => {
    const job = await seedCandidate(1n);
    simulateProcessWithdrawals.mockRejectedValueOnce(new Error('Pool__PortalContextMismatch()'));

    await publish([job]);

    expect(sendAndMonitorTransaction).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('retrying');
    expect(reconciled.retries).toBe(1);
  });

  it('tombstones a job that has exhausted its submission retry budget on a genuine send failure', async () => {
    const seeded = await seedCandidate(1n);
    // At the retry cap; a real send failure (not an economic skip) is what spends the last of the budget.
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

    publisher.addBatch([a], wrapped);
    publisher.addBatch([b], wrapped);
    // Drain by enqueuing a trailing no-op behind both batches.
    await (publisher as any).publishQueue.put(() => {});

    expect(sendAndMonitorTransaction).toHaveBeenCalledTimes(2);
    await publisher.stop();
  });

  it('buildBatchSubmission produces the same wrapped call the manager quotes gas on', () => {
    const job = detachedCandidate(1n);
    const args = [context.l1Portal.toString(), context.subsidyManager.toString(), [toWithdrawalRequest(job)]] as [
      `0x${string}`,
      `0x${string}`,
      ReturnType<typeof toWithdrawalRequest>[],
    ];
    const request = buildBatchSubmission({
      pool: poolAddress,
      operationExecutor,
      payoutToken: context.token,
      args,
      allowUnprofitable: false,
    });
    expect(request.to.toLowerCase()).toBe(operationExecutor.toString().toLowerCase());

    const direct = buildBatchSubmission({
      pool: poolAddress,
      operationExecutor,
      payoutToken: context.token,
      args,
      allowUnprofitable: true,
    });
    expect(direct.to.toLowerCase()).toBe(poolAddress.toString().toLowerCase());
  });
});

// Minimal `execute` ABI entry for decoding the wrapper calldata in assertions.
const executeAbiEntry = {
  type: 'function',
  name: 'execute',
  inputs: [
    { name: '_target', type: 'address' },
    { name: '_data', type: 'bytes' },
    { name: '_payoutToken', type: 'address' },
    { name: '_minPayout', type: 'uint256' },
  ],
  outputs: [{ name: 'payout', type: 'uint256' }],
  stateMutability: 'nonpayable',
} as const;
