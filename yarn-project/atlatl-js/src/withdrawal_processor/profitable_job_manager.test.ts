import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { L1_TRANSACTION_GAS_CAP } from '../types.js';
import { ProfitableJobManager } from './profitable_job_manager.js';
import { BatchingPolicy, CandidateWithdrawalJob, PortalConfig, PortalContext, ProvenWithdrawalJob } from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';

const DEFERRAL_BACKOFF_MS = 30_000;

describe('ProfitableJobManager', () => {
  let store: InMemoryWithdrawalJobStore;
  let context: PortalContext;
  let gasMultiplier: bigint;
  let estimateGas: jest.Mock<() => Promise<bigint>>;
  let quoteBatch: jest.Mock<() => Promise<{ subsidy: bigint }>>;
  let getGasCost: jest.Mock<(gas: bigint) => Promise<bigint>>;
  let hasMessageBeenConsumedAtEpoch: jest.Mock<() => Promise<boolean>>;
  let onProfitableBatch: jest.Mock<(jobs: CandidateWithdrawalJob[], reassess: () => Promise<boolean>) => void>;
  let onError: jest.Mock<(error: unknown) => void>;

  const defaultPolicy: BatchingPolicy = {
    minWithdrawalReward: 0n,
    minBatchReward: 0n,
    minWithdrawalProfit: 0n,
    minWithdrawalProfitMarginBps: 0n,
    minBatchProfit: 0n,
    minBatchProfitMarginBps: 0n,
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
    subsidyModel: { quoteBatch: () => quoteBatch() },
    policy,
  });

  const makeManager = () =>
    new ProfitableJobManager({
      portals: [],
      store,
      outbox: {
        hasMessageBeenConsumedAtEpoch: (...args: any[]) => (hasMessageBeenConsumedAtEpoch as any)(...args),
      } as any,
      pool: {
        getContract: () => ({
          estimateGas: { processWithdrawalsAllowingSkip: estimateGas, processWithdrawals: estimateGas },
        }),
      } as any,
      senderAddress: EthAddress.random(),
      priceOracle: {
        getGasCost,
        getNativeTokenPrice: (v: bigint) => Promise.resolve(v),
        getTokenPrice: (_t: EthAddress, v: bigint) => Promise.resolve(v),
      } as any,
      transactionPolicy: { allowSkip: true, maxBatchGas: L1_TRANSACTION_GAS_CAP },
      defaultBatchingPolicy: defaultPolicy,
      intervalMs: 1_000_000,
      deferralBackoffMs: DEFERRAL_BACKOFF_MS,
      onProfitableBatch,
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
    gasMultiplier = 1n;
    estimateGas = jest.fn(() => Promise.resolve(200_000n));
    quoteBatch = jest.fn(() => Promise.resolve({ subsidy: 0n }));
    getGasCost = jest.fn((gas: bigint) => Promise.resolve(gas * gasMultiplier));
    hasMessageBeenConsumedAtEpoch = jest.fn(() => Promise.resolve(false));
    onProfitableBatch = jest.fn();
    onError = jest.fn();
  });

  describe('findProfitableJobs', () => {
    it('with allowUnprofitable, skips all price and subsidy queries during selection and reassessment', async () => {
      const manager = makeManager();
      const { batch, reassess } = await (manager as any).findProfitableJobs(portalConfig({ allowUnprofitable: true }), [
        provenJob('a'),
      ]);

      expect(batch).toHaveLength(1);
      expect(quoteBatch).not.toHaveBeenCalled();
      expect(getGasCost).not.toHaveBeenCalled();

      await expect(reassess()).resolves.toBe(true);
      expect(quoteBatch).not.toHaveBeenCalled();
      expect(getGasCost).not.toHaveBeenCalled();
    });

    it('reassess short-circuits to true without re-quoting when the gas price has not risen', async () => {
      const manager = makeManager();
      const { batch, reassess } = await (manager as any).findProfitableJobs(
        portalConfig({ allowUnprofitable: false }),
        [provenJob('a', { tip: 300_000n })],
      );

      expect(batch).toHaveLength(1);
      const quoteCallsAfterSelection = quoteBatch.mock.calls.length;
      expect(quoteCallsAfterSelection).toBeGreaterThan(0);

      await expect(reassess()).resolves.toBe(true);
      // No further subsidy query: the gas price is unchanged, so the earlier quote still holds.
      expect(quoteBatch).toHaveBeenCalledTimes(quoteCallsAfterSelection);
    });

    it('reassess re-quotes when the gas price rises and rejects a batch that no longer clears', async () => {
      const manager = makeManager();
      const { batch, reassess } = await (manager as any).findProfitableJobs(
        portalConfig({ allowUnprofitable: false }),
        [provenJob('a', { tip: 300_000n })],
      );
      expect(batch).toHaveLength(1);

      // Gas triples: the batch's fixed reward no longer covers the cost.
      gasMultiplier = 3n;
      const quoteCallsAfterSelection = quoteBatch.mock.calls.length;

      await expect(reassess()).resolves.toBe(false);
      expect(quoteBatch.mock.calls.length).toBeGreaterThan(quoteCallsAfterSelection);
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

      expect(onProfitableBatch).toHaveBeenCalledTimes(1);
      const emitted = onProfitableBatch.mock.calls[0][0];
      expect(emitted).toHaveLength(1);
      expect(emitted[0].id).toBe(pending.id);

      const remaining = await store.getJobs();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].id).toBe(pending.id);
      expect(remaining[0].status).toBe('candidate');
    });

    it('defers the evaluated jobs when no profitable batch can be formed', async () => {
      const manager = makeManager();
      // Gas cost dwarfs the tip, so even the highest-tip candidate misses the profit floor and the batch is empty.
      gasMultiplier = 100n;
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });

      const before = Date.now();
      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: false }), [job]);

      expect(onProfitableBatch).not.toHaveBeenCalled();
      // The job stays proven with its budget intact but is backed off, so it is not re-priced every poll.
      const [deferred] = await store.getJobs();
      expect(deferred.status).toBe('proven');
      expect(deferred.retries).toBe(0);
      expect(deferred.deferredUntil).toBeGreaterThanOrEqual(before + DEFERRAL_BACKOFF_MS);
    });

    it('emits nothing when every job has already been consumed', async () => {
      const manager = makeManager();
      const a = await seed('proven', { leafId: 1n });
      const b = await seed('proven', { leafId: 2n });
      hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true }), [a, b]);

      expect(onProfitableBatch).not.toHaveBeenCalled();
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

    it('re-prices the whole proven set — deferred jobs included — when a fresh job triggers a poll', async () => {
      const manager = makeManager();
      const evalSpy = jest.spyOn(manager as any, 'evaluatePortal').mockResolvedValue(undefined);
      const deferred = await seed('proven', { leafId: 1n });
      await store.updateJobs([{ ...deferred, deferredUntil: Date.now() + 60_000 }]);
      const fresh = await seed('proven', { leafId: 2n });

      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));

      // The still-deferred job is priced alongside the fresh one, not filtered out: a set that clears the floor
      // only in aggregate must never be split into groups that never meet.
      expect(evalSpy).toHaveBeenCalledTimes(1);
      const evaluated = (evalSpy.mock.calls[0][1] as ProvenWithdrawalJob[]).map(j => j.id).sort();
      expect(evaluated).toEqual([deferred.id, fresh.id].sort());
    });

    it('batches two jobs unprofitable alone but profitable together, across a deferral', async () => {
      const manager = makeManager();
      // Constant 200k per-batch gas: a lone 150k tip misses the floor, but two together clear it.
      estimateGas.mockResolvedValue(200_000n);
      await seed('proven', { leafId: 1n, tip: 150_000n });

      // Poll 1: group 1 alone is unprofitable and is deferred.
      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: false }));
      expect(onProfitableBatch).not.toHaveBeenCalled();

      // Group 2 arrives while group 1 is still inside its backoff window.
      await seed('proven', { leafId: 2n, tip: 150_000n });

      // Poll 2: the fresh job re-prices the whole set, so the two combine into a profitable batch rather than
      // leapfrogging on offset backoffs and starving forever.
      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: false }));
      expect(onProfitableBatch).toHaveBeenCalledTimes(1);
      expect(onProfitableBatch.mock.calls[0][0]).toHaveLength(2);
    });

    it('waits (skips evaluation) while any candidate is still in flight', async () => {
      const manager = makeManager();
      const evalSpy = jest.spyOn(manager as any, 'evaluatePortal').mockResolvedValue(undefined);
      await seed('proven', { leafId: 1n });
      await seed('candidate', { leafId: 2n });

      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));

      expect(evalSpy).not.toHaveBeenCalled();
    });

    it('reports a failed evaluation via onError and keeps polling instead of shutting down', async () => {
      const manager = makeManager();
      await seed('proven', { leafId: 1n });
      // The gas estimation fails on the first poll only (e.g. a transient RPC error).
      estimateGas.mockRejectedValueOnce(new Error('rpc down'));

      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onProfitableBatch).not.toHaveBeenCalled();

      // The next poll succeeds: the manager was not shut down by the earlier failure.
      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: true }));
      expect(onProfitableBatch).toHaveBeenCalledTimes(1);
    });
  });
});
