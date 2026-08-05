import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { L1_TRANSACTION_GAS_CAP } from '../types.js';
import { BatchJobManager } from './batch_job_manager.js';
import type { BatchSubmissionOptions } from './batch_publisher.js';
import { BatchingPolicy, CandidateWithdrawalJob, PortalConfig, PortalContext, ProvenWithdrawalJob } from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';

const DEFERRAL_BACKOFF_MS = 30_000;

describe('BatchJobManager', () => {
  let store: InMemoryWithdrawalJobStore;
  let context: PortalContext;
  let clientEstimateGas: jest.Mock<(request: { to: string; data: string }) => Promise<bigint>>;
  let simulateProcessWithdrawals: jest.Mock<(args: any) => Promise<{ result: { success: boolean }[] }>>;
  let hasMessageBeenConsumedAtEpoch: jest.Mock<() => Promise<boolean>>;
  let addBatch: jest.Mock<(jobs: CandidateWithdrawalJob[], opts: BatchSubmissionOptions) => void>;
  let onError: jest.Mock<(error: unknown) => void>;
  let poolAddress: EthAddress;
  let operationExecutor: EthAddress;
  let senderAddress: EthAddress;

  const defaultPolicy: BatchingPolicy = {
    minWithdrawalTip: 0n,
    allowUnprofitable: false,
  };

  const provenJob = (id: string, opts: { tip?: bigint; leafId?: bigint } = {}): ProvenWithdrawalJob => ({
    status: 'proven',
    id,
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
      processorTip: opts.tip ?? 300_000n,
      proverTip: 10n,
      policyData: '0x',
      withdrawalIndex: 0,
      messageHash: Fr.random(),
      messageIndexInTx: 0,
      leafId: opts.leafId ?? 1n,
      membershipWitness: { leafIndex: 0n, siblingPath: { pathSize: 10 } } as any,
    },
    processData: '0xabcd',
    updatedAt: 0,
    retries: 0,
  });

  const portalConfig = (policy: Partial<BatchingPolicy>): PortalConfig => ({
    context,
    adaptor: { decodeMessages: () => [], buildProcessData: () => ({ status: 'error' }) },
    policy,
  });

  const makeManager = (opts: { maxRetries?: number } = {}) =>
    new BatchJobManager({
      portals: [],
      store,
      outbox: {
        hasMessageBeenConsumedAtEpoch: (...args: any[]) => (hasMessageBeenConsumedAtEpoch as any)(...args),
      } as any,
      pool: {
        address: poolAddress,
        client: { estimateGas: (request: any) => clientEstimateGas(request) },
        getContract: () => ({
          simulate: { processWithdrawals: simulateProcessWithdrawals },
        }),
      } as any,
      senderAddress,
      operationExecutor,
      transactionPolicy: { maxBatchGas: L1_TRANSACTION_GAS_CAP },
      defaultBatchingPolicy: defaultPolicy,
      intervalMs: 1_000_000,
      deferralBackoffMs: DEFERRAL_BACKOFF_MS,
      maxRetries: opts.maxRetries ?? 50,
      publisher: { addBatch },
      onError,
    });

  // Seed the store with a job at the given status, wired with the witness fields the manager reads.
  const seed = async (status: 'proven' | 'candidate', opts: { tip?: bigint; leafId?: bigint } = {}) => {
    await store.addJobs(
      { checkpointNumber: CheckpointNumber(10), blockNumber: BlockNumber(10), blockHash: `0x${'0'.repeat(64)}` },
      [
        {
          portal: context,
          tx: provenJob('_', opts).tx,
          message: {
            content: Fr.random(),
            operationSelector: '0x12345678',
            l1Recipient: EthAddress.random(),
            processorTip: opts.tip ?? 300_000n,
            proverTip: 10n,
            policyData: '0x',
            withdrawalIndex: 0,
            messageHash: Fr.random(),
            messageIndexInTx: 0,
          },
        },
      ],
    );
    const [discovered] = (await store.getJobs()).slice(-1);
    const job = {
      ...discovered,
      status,
      processData: '0xabcd',
      message: {
        ...discovered.message,
        leafId: opts.leafId ?? 1n,
        membershipWitness: { leafIndex: 0n, siblingPath: { pathSize: 10 } } as any,
      },
    } as ProvenWithdrawalJob;
    await store.updateJobs([job]);
    return job;
  };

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
    clientEstimateGas = jest.fn(() => Promise.resolve(200_000n));
    // Zero-subsidy mini-Pool: an entry succeeds iff its tip alone clears the per-op floor the caller passed.
    simulateProcessWithdrawals = jest.fn((args: any) => {
      const [, , withdrawals] = args;
      return Promise.resolve({ result: withdrawals.map(() => ({ success: true })) });
    });
    hasMessageBeenConsumedAtEpoch = jest.fn(() => Promise.resolve(false));
    addBatch = jest.fn();
    onError = jest.fn();
  });

  describe('findSubmittableJobs', () => {
    it('pre-screens as the executor in the wrapped mode, matching the real call in-Pool msg.sender', async () => {
      const manager = makeManager();
      await (manager as any).findSubmittableJobs(portalConfig({ allowUnprofitable: false }), [provenJob('a')]);

      expect((simulateProcessWithdrawals.mock.calls[0] as any)[1]).toEqual({ account: operationExecutor.toString() });
    });

    it('pre-screens as the signer EOA with allowUnprofitable', async () => {
      const manager = makeManager();
      await (manager as any).findSubmittableJobs(portalConfig({ allowUnprofitable: true }), [provenJob('a')]);

      expect((simulateProcessWithdrawals.mock.calls[0] as any)[1]).toEqual({ account: senderAddress.toString() });
    });

    it('quotes gas on the wrapped executor call in the default mode', async () => {
      const manager = makeManager();
      await (manager as any).findSubmittableJobs(portalConfig({ allowUnprofitable: false }), [provenJob('a')]);

      expect(clientEstimateGas).toHaveBeenCalledTimes(1);
      const request = clientEstimateGas.mock.calls[0][0] as any;
      expect(request.to.toLowerCase()).toBe(operationExecutor.toString().toLowerCase());
      expect(request.account.toLowerCase()).toBe(senderAddress.toString().toLowerCase());
    });

    it('quotes gas on the direct Pool call with allowUnprofitable', async () => {
      const manager = makeManager();
      await (manager as any).findSubmittableJobs(portalConfig({ allowUnprofitable: true }), [provenJob('a')]);

      const request = clientEstimateGas.mock.calls[0][0] as any;
      expect(request.to.toLowerCase()).toBe(poolAddress.toString().toLowerCase());
    });

    it('returns an empty batch when even the top candidate overshoots the tx gas cap', async () => {
      const manager = makeManager();
      clientEstimateGas.mockResolvedValue(L1_TRANSACTION_GAS_CAP + 1n);
      const { batch } = await (manager as any).findSubmittableJobs(portalConfig({ allowUnprofitable: false }), [
        provenJob('a', { tip: 150_000n }),
      ]);

      expect(batch).toHaveLength(0);
      // The pre-screen simulation runs even with no floor configured, to catch Portal-call reverts.
      expect(simulateProcessWithdrawals).toHaveBeenCalledTimes(1);
    });

    it('treats explicitly-undefined policy fields as unset, falling back to the defaults', async () => {
      const manager = makeManager();
      const { batch, allowUnprofitable } = await (manager as any).findSubmittableJobs(
        portalConfig({ allowUnprofitable: false, minWithdrawalTip: undefined, maxItemsPerBatch: undefined }),
        [provenJob('a', { tip: 300_000n })],
      );

      // Identical to an empty policy: the defaults admit the job and keep the wrapped submission mode.
      expect(batch).toHaveLength(1);
      expect(allowUnprofitable).toBe(false);
    });
  });

  describe('evaluatePortal', () => {
    it('deletes already-consumed jobs and emits the rest as a candidate batch', async () => {
      const manager = makeManager();
      const consumed = await seed('proven', { leafId: 1n });
      const pending = await seed('proven', { leafId: 2n });
      // Only the first job's leaf reads as consumed.
      const consumedByLeaf = new Set([1n]);
      hasMessageBeenConsumedAtEpoch.mockImplementation((...args: any[]) =>
        Promise.resolve(consumedByLeaf.has(args[1])),
      );

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true }), [consumed, pending]);

      expect(addBatch).toHaveBeenCalledTimes(1);
      const emitted = addBatch.mock.calls[0][0];
      expect(emitted).toHaveLength(1);
      expect(emitted[0].id).toBe(pending.id);

      const remaining = await store.getJobs();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].id).toBe(pending.id);
      expect(remaining[0].status).toBe('candidate');
    });

    it('threads the effective allowUnprofitable mode through to the publisher', async () => {
      const manager = makeManager();
      const job = await seed('proven', { leafId: 1n });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true }), [job]);

      expect(addBatch.mock.calls[0][1]).toEqual({ allowUnprofitable: true });
    });

    it('defers the evaluated jobs when no submittable batch can be formed', async () => {
      const manager = makeManager();
      // Every quote overshoots the tx gas cap, so the batch comes back empty.
      clientEstimateGas.mockResolvedValue(L1_TRANSACTION_GAS_CAP + 1n);
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });

      const before = Date.now();
      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: false }), [job]);

      expect(addBatch).not.toHaveBeenCalled();
      // The job stays proven with its budget intact but is backed off, so it is not re-screened every poll.
      const [deferred] = await store.getJobs();
      expect(deferred.status).toBe('proven');
      expect(deferred.retries).toBe(0);
      expect(deferred.deferredUntil).toBeGreaterThanOrEqual(before + DEFERRAL_BACKOFF_MS);
    });

    it('parks a withdrawal below the operator minimum tip as unqualified, without any Pool simulation', async () => {
      const manager = makeManager();
      const healthy = await seed('proven', { leafId: 1n, tip: 300_000n });
      const underTipped = await seed('proven', { leafId: 2n, tip: 5n });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true, minWithdrawalTip: 100n }), [
        healthy,
        underTipped,
      ]);

      // The tip is known off-chain, so the under-tipped job is dropped before the pre-screen ever sees it.
      expect(simulateProcessWithdrawals).toHaveBeenCalledTimes(1);
      expect((simulateProcessWithdrawals.mock.calls[0][0] as any)[2]).toHaveLength(1);
      expect(addBatch).toHaveBeenCalledTimes(1);
      const emitted = addBatch.mock.calls[0][0];
      expect(emitted).toHaveLength(1);
      expect(emitted[0].id).toBe(healthy.id);
      // The tip can never change, so the job is parked terminally rather than backed off — the poller's
      // proven/candidate query no longer sees it, and only a restart (which rebuilds durable jobs) re-screens it.
      const parked = (await store.getJobs()).find(job => job.id === underTipped.id)!;
      expect(parked.status).toBe('unqualified');
      expect(await store.getJobs({ statuses: ['proven', 'candidate'] })).not.toContainEqual(
        expect.objectContaining({ id: underTipped.id }),
      );
    });

    it('sends a withdrawal whose Portal call reverts back through the retry path and still emits the eligible one', async () => {
      const manager = makeManager();
      const healthy = await seed('proven', { leafId: 1n, tip: 300_000n });
      const reverting = await seed('proven', { leafId: 2n, tip: 200_000n });
      // Mini-Pool where the 200k-tip entry's Portal call reverts: skipped despite clearing the (zero) floor.
      simulateProcessWithdrawals.mockImplementation((args: any) => {
        const [, , withdrawals] = args;
        return Promise.resolve({
          result: withdrawals.map((w: any) => ({ success: BigInt(w.subsidyContext.tip) !== 200_000n })),
        });
      });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true }), [healthy, reverting]);

      expect(addBatch).toHaveBeenCalledTimes(1);
      expect(addBatch.mock.calls[0][0]).toHaveLength(1);
      expect(addBatch.mock.calls[0][0][0].id).toBe(healthy.id);
      // No floor is configured, so the skip is provably a Portal-call failure: it burns a retry (bounded by the
      // budget) instead of deferring forever, and goes back through the builder for a rebuild.
      const retried = (await store.getJobs()).find(job => job.id === reverting.id)!;
      expect(retried.status).toBe('retrying');
      expect(retried.retries).toBe(1);
    });

    it('tombstones a Portal-reverting withdrawal once its retry budget is exhausted', async () => {
      const manager = makeManager({ maxRetries: 0 });
      const reverting = await seed('proven', { leafId: 1n, tip: 200_000n });
      simulateProcessWithdrawals.mockResolvedValue({ result: [{ success: false }] });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true }), [reverting]);

      const failed = (await store.getJobs()).find(job => job.id === reverting.id)!;
      expect(failed.status).toBe('failed');
      expect((failed as any).failureReason).toContain('pre-screen');
    });

    it('retries a Portal-reverting withdrawal even when the remaining batch is unsubmittable', async () => {
      const manager = makeManager();
      // The healthy job alone overshoots the gas cap, so the batch comes back empty; the reverting job must still
      // burn a retry rather than joining the blanket deferral (which would re-select the identical set forever).
      clientEstimateGas.mockResolvedValue(L1_TRANSACTION_GAS_CAP + 1n);
      const unsubmittable = await seed('proven', { leafId: 1n, tip: 300_000n });
      const reverting = await seed('proven', { leafId: 2n, tip: 200_000n });
      simulateProcessWithdrawals.mockImplementation((args: any) => {
        const [, , withdrawals] = args;
        return Promise.resolve({
          result: withdrawals.map((w: any) => ({ success: BigInt(w.subsidyContext.tip) !== 200_000n })),
        });
      });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: false }), [unsubmittable, reverting]);

      expect(addBatch).not.toHaveBeenCalled();
      const jobs = await store.getJobs();
      const retried = jobs.find(job => job.id === reverting.id)!;
      expect(retried.status).toBe('retrying');
      expect(retried.retries).toBe(1);
      expect(retried.deferredUntil).toBeUndefined();
      const deferred = jobs.find(job => job.id === unsubmittable.id)!;
      expect(deferred.status).toBe('proven');
      expect(deferred.deferredUntil).toBeGreaterThanOrEqual(Date.now());
    });

    it('bounds the floor pre-screen to the batch item cap, leaving overflow candidates unstamped for later rounds', async () => {
      const manager = makeManager();
      const first = await seed('proven', { leafId: 1n, tip: 300_000n });
      const second = await seed('proven', { leafId: 2n, tip: 200_000n });
      const overflow = await seed('proven', { leafId: 3n, tip: 100_000n });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true, maxItemsPerBatch: 2 }), [
        first,
        second,
        overflow,
      ]);

      // Only the top-2 tips are simulated and batched; the overflow job keeps no backoff so the next round picks
      // it up as soon as this batch settles.
      expect(simulateProcessWithdrawals).toHaveBeenCalledTimes(1);
      expect((simulateProcessWithdrawals.mock.calls[0][0] as any)[2]).toHaveLength(2);
      expect(addBatch.mock.calls[0][0].map((job: any) => job.id).sort()).toEqual([first.id, second.id].sort());
      const remaining = (await store.getJobs()).find(job => job.id === overflow.id)!;
      expect(remaining.status).toBe('proven');
      expect(remaining.deferredUntil).toBeUndefined();
    });

    it('rolls candidates back to proven when handing the batch to the publisher fails, so the poller is not wedged', async () => {
      const manager = makeManager();
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });
      addBatch.mockImplementationOnce(() => {
        throw new Error('publisher rejected batch');
      });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true }), [job]);

      // An orphaned 'candidate' row would make pollPortal wait forever for a batch the publisher never got.
      const [restored] = await store.getJobs();
      expect(restored.status).toBe('proven');

      // The next round retries the same batch successfully.
      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true }), [restored as any]);
      expect(addBatch).toHaveBeenCalledTimes(2);
      expect((await store.getJobs())[0].status).toBe('candidate');
    });

    it('recovers from a partial candidate write by rolling the whole batch back to proven', async () => {
      const manager = makeManager();
      const a = await seed('proven', { leafId: 1n, tip: 300_000n });
      const b = await seed('proven', { leafId: 2n, tip: 250_000n });
      // A store without atomic writes: the first update call flips one row, then dies.
      const realUpdate = store.updateJobs.bind(store);
      jest.spyOn(store, 'updateJobs').mockImplementationOnce(async jobs => {
        await realUpdate([jobs[0]]);
        throw new Error('storage write failed');
      });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true }), [a, b]);

      expect(addBatch).not.toHaveBeenCalled();
      const statuses = (await store.getJobs()).map(job => job.status);
      expect(statuses).toEqual(['proven', 'proven']);
    });

    it('defers the whole candidate set when selection itself throws, so the poller cannot hot-loop it', async () => {
      const manager = makeManager();
      // A revert the pre-screen does not predict (e.g. a subsidy-manager revert): selection fails as a whole.
      clientEstimateGas.mockRejectedValue(new Error('SubsidyManager__Reverted'));
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });

      const before = Date.now();
      await expect((manager as any).evaluatePortal(portalConfig({ allowUnprofitable: false }), [job])).rejects.toThrow(
        'SubsidyManager__Reverted',
      );

      expect(addBatch).not.toHaveBeenCalled();
      const [deferred] = await store.getJobs();
      expect(deferred.deferredUntil).toBeGreaterThanOrEqual(before + DEFERRAL_BACKOFF_MS);
    });

    it('emits nothing when every job has already been consumed', async () => {
      const manager = makeManager();
      const a = await seed('proven', { leafId: 1n });
      const b = await seed('proven', { leafId: 2n });
      hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true }), [a, b]);

      expect(addBatch).not.toHaveBeenCalled();
      expect(await store.getJobs()).toHaveLength(0);
    });
  });

  describe('pollPortal', () => {
    it('evaluates a portal whose jobs are all proven', async () => {
      const manager = makeManager();
      const evalSpy = jest.spyOn(manager as any, 'evaluatePortal').mockResolvedValue(undefined);
      await seed('proven', { leafId: 1n });

      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));

      expect(evalSpy).toHaveBeenCalledTimes(1);
    });

    it('skips a proven job still inside its deferral backoff window', async () => {
      const manager = makeManager();
      const evalSpy = jest.spyOn(manager as any, 'evaluatePortal').mockResolvedValue(undefined);
      const job = await seed('proven', { leafId: 1n });
      await store.updateJobs([{ ...job, deferredUntil: Date.now() + 60_000 }]);

      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));

      expect(evalSpy).not.toHaveBeenCalled();
    });

    it('evaluates a proven job once its deferral backoff has elapsed', async () => {
      const manager = makeManager();
      const evalSpy = jest.spyOn(manager as any, 'evaluatePortal').mockResolvedValue(undefined);
      const job = await seed('proven', { leafId: 1n });
      await store.updateJobs([{ ...job, deferredUntil: Date.now() - 1 }]);

      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));

      expect(evalSpy).toHaveBeenCalledTimes(1);
    });

    it('re-screens the whole proven set — deferred jobs included — when a fresh job triggers a poll', async () => {
      const manager = makeManager();
      const evalSpy = jest.spyOn(manager as any, 'evaluatePortal').mockResolvedValue(undefined);
      const deferred = await seed('proven', { leafId: 1n });
      await store.updateJobs([{ ...deferred, deferredUntil: Date.now() + 60_000 }]);
      const fresh = await seed('proven', { leafId: 2n });

      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));

      // The still-deferred job is screened alongside the fresh one, not filtered out, so it joins the batch.
      expect(evalSpy).toHaveBeenCalledTimes(1);
      const evaluated = (evalSpy.mock.calls[0][1] as ProvenWithdrawalJob[]).map(j => j.id).sort();
      expect(evaluated).toEqual([deferred.id, fresh.id].sort());
    });

    it('waits (skips evaluation) while any candidate is still in flight', async () => {
      const manager = makeManager();
      const evalSpy = jest.spyOn(manager as any, 'evaluatePortal').mockResolvedValue(undefined);
      await seed('proven', { leafId: 1n });
      await seed('candidate', { leafId: 2n });

      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));

      expect(evalSpy).not.toHaveBeenCalled();
    });

    it('reports a failed evaluation via onError, defers the set, and keeps polling instead of shutting down', async () => {
      const manager = makeManager();
      const job = await seed('proven', { leafId: 1n });
      // The gas estimation fails on the first poll only (e.g. a transient RPC error).
      clientEstimateGas.mockRejectedValueOnce(new Error('rpc down'));

      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));
      expect(onError).toHaveBeenCalledTimes(1);
      expect(addBatch).not.toHaveBeenCalled();

      // The failure backed the job off (a persistent failure must not hot-loop); once the backoff lapses the next
      // poll succeeds: the manager was not shut down by the earlier failure.
      const [deferred] = await store.getJobs();
      expect(deferred.deferredUntil).toBeGreaterThanOrEqual(Date.now());
      await store.updateJobs([{ ...job, ...deferred, deferredUntil: Date.now() - 1 }]);
      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));
      expect(addBatch).toHaveBeenCalledTimes(1);
    });
  });
});
