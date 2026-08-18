import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { maxUint256 } from 'viem';

import { MAX_ITEMS_PER_BATCH } from '../batch_selection.js';
import { EXECUTOR_MAX_OVERHEAD_GAS } from './config.js';
import { ProfitableJobBatchSubmitter } from './profitable_job_batch_submitter.js';
import { BatchingPolicy, CandidateWithdrawalJob, PortalConfig, PortalContext, ProvenWithdrawalJob } from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';

const DEFERRAL_BACKOFF_MS = 30_000;

/** Pin the clock past a Portal's backoff window so the next poll re-evaluates an unchanged set. */
const advanceClockPastBackoff = () => {
  const resumeAt = Date.now() + DEFERRAL_BACKOFF_MS;
  jest.spyOn(Date, 'now').mockReturnValue(resumeAt);
};

describe('ProfitableJobBatchSubmitter', () => {
  let store: InMemoryWithdrawalJobStore;
  let context: PortalContext;
  let networkGasPriceWei: bigint;
  let estimateGas: jest.Mock<(args: any, options?: any) => Promise<bigint>>;
  let simulateProcessWithdrawals: jest.Mock<(args: any, options?: any) => Promise<{ result: any }>>;
  /** Subsidy the mini-Pool quotes for a batch. The submitter reads it out of the simulated Pool call. */
  let simulatedSubsidy: bigint;
  let getEffectiveGasPriceWei: jest.Mock<() => Promise<bigint>>;
  let weiToUSD: jest.Mock<(wei: bigint) => Promise<bigint>>;
  let hasMessageBeenConsumedAtEpoch: jest.Mock<() => Promise<boolean>>;
  let addBatch: jest.Mock<(jobs: CandidateWithdrawalJob[]) => void>;
  let onError: jest.Mock<(error: unknown) => void>;

  const defaultPolicy: BatchingPolicy = {
    minWithdrawalTip: 0n,
    minWithdrawalProfit: 0n,
    minWithdrawalProfitMarginBps: 0n,
    minBatchProfit: 0n,
    minBatchProfitMarginBps: 0n,
  };

  /**
   * A mini-Pool `processWithdrawals` simulation: `succeeds` decides each entry's fate, and the call returns the
   * Pool's `(results, totalSubsidy)` pair. Only the subsidy word is read as a quote.
   */
  const poolSimulation =
    (succeeds: (tip: bigint) => boolean) =>
    (args: any): Promise<{ result: any }> => {
      const [, , withdrawals] = args;
      const results = withdrawals.map((w: any) => ({ success: succeeds(BigInt(w.subsidyContext.tip)) }));
      return Promise.resolve({ result: [results, simulatedSubsidy] });
    };

  /** The gas price the last quoting simulation ran at, or undefined if none quoted. */
  const lastQuotedGasPrice = (): bigint | undefined =>
    simulateProcessWithdrawals.mock.calls
      .map(call => (call[1] as any)?.gasPrice)
      .filter((price): price is bigint => price !== undefined)
      .at(-1);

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

  const portalConfig = (policy: Partial<BatchingPolicy> = {}): PortalConfig => ({
    context,
    adaptor: { decodeMessages: () => [], buildProcessData: () => ({ status: 'error' }) },
    policy,
  });

  const makeSubmitter = (priceOracle?: object, opts: { maxRetries?: number; allowUnprofitable?: boolean } = {}) =>
    new ProfitableJobBatchSubmitter({
      portals: [],
      store,
      outbox: {
        hasMessageBeenConsumedAtEpoch: (...args: any[]) => (hasMessageBeenConsumedAtEpoch as any)(...args),
      } as any,
      pool: {
        getContract: () => ({
          estimateGas: { processWithdrawals: estimateGas },
          simulate: { processWithdrawals: (...args: any[]) => (simulateProcessWithdrawals as any)(...args) },
        }),
      } as any,
      senderAddress: EthAddress.random(),
      priceOracle: (priceOracle ?? { weiToUSD }) as any,
      getEffectiveGasPriceWei,
      defaultBatchingPolicy: defaultPolicy,
      allowUnprofitable: opts.allowUnprofitable ?? false,
      intervalMs: 1_000_000,
      deferralBackoffMs: DEFERRAL_BACKOFF_MS,
      maxRetries: opts.maxRetries ?? 50,
      publisher: { addBatch },
      onError,
    });

  // Seed the store with a job at the given status, wired with the witness fields the submitter reads.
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
    networkGasPriceWei = 1n;
    estimateGas = jest.fn(() => Promise.resolve(200_000n));
    simulatedSubsidy = 0n;
    // Mini-Pool: every entry's Portal call succeeds unless a test overrides this.
    simulateProcessWithdrawals = jest.fn(poolSimulation(() => true));
    getEffectiveGasPriceWei = jest.fn(() => Promise.resolve(networkGasPriceWei));
    weiToUSD = jest.fn((wei: bigint) => Promise.resolve(wei));
    hasMessageBeenConsumedAtEpoch = jest.fn(() => Promise.resolve(false));
    addBatch = jest.fn();
    onError = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('findProfitableJobs', () => {
    it('quotes and prices at the network gas estimate', async () => {
      networkGasPriceWei = 10n;
      const submitter = makeSubmitter();

      await (submitter as any).findProfitableJobs(portalConfig(), [provenJob('a', { tip: 2_000_000n })]);

      expect(lastQuotedGasPrice()).toBe(10n);
      expect(weiToUSD).toHaveBeenCalledWith((200_000n + EXECUTOR_MAX_OVERHEAD_GAS) * 10n);
    });

    it('adds the executor overhead to the quoted batch gas, pricing the tx the publisher actually sends', async () => {
      const submitter = makeSubmitter();

      await (submitter as any).findProfitableJobs(portalConfig(), [provenJob('a', { tip: 2_000_000n })]);

      // estimateGas returns 200k for the bare Pool call; the profit check prices the executor-wrapped tx.
      expect(weiToUSD).toHaveBeenCalledWith(200_000n + EXECUTOR_MAX_OVERHEAD_GAS);
    });

    it('drops a job whose own tip does not cover its own marginal gas', async () => {
      // Gas that scales with the batch, so a job has a marginal cost to compare its tip against. Both jobs
      // together profit 1.735M; the fat one alone profits 1.785M, so the dust job costs more than it brings.
      estimateGas = jest.fn((args: any) => Promise.resolve(150_000n * BigInt(args[2].length)));
      const submitter = makeSubmitter();

      const { batch } = await (submitter as any).findProfitableJobs(portalConfig(), [
        provenJob('fat', { tip: 2_000_000n }),
        provenJob('dust', { tip: 100_000n, leafId: 2n }),
      ]);

      expect(batch.map((job: any) => job.id)).toEqual(['fat']);
    });

    it('with allowUnprofitable, skips the subsidy quote but still prices the gas estimate', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const { batch } = await (submitter as any).findProfitableJobs(portalConfig(), [provenJob('a')]);

      expect(batch).toHaveLength(1);
      expect(lastQuotedGasPrice()).toBeUndefined();
      expect(weiToUSD).not.toHaveBeenCalled();
      // The subsidy-release branch is only taken at a real gas price, so the estimate needs one even here.
      expect(estimateGas.mock.calls[0][1]).toMatchObject({ gasPrice: networkGasPriceWei });
    });

    // Without a gas price the Pool quotes no subsidy, so the branch that releases it never runs.
    it('estimates gas at the batch gas price, with the sender balance overridden', async () => {
      networkGasPriceWei = 10n;
      const submitter = makeSubmitter();

      await (submitter as any).findProfitableJobs(portalConfig(), [provenJob('a', { tip: 2_000_000n })]);

      const [, options] = estimateGas.mock.calls[0] as [unknown, any];
      expect(options.gasPrice).toBe(10n);
      expect(options.stateOverride).toEqual([{ address: options.account, balance: maxUint256 }]);
    });

    it('returns an empty batch (unprofitable) when even the top candidate cannot cover gas', async () => {
      const submitter = makeSubmitter();
      // A lone 150k tip cannot cover the 200k gas cost without a subsidy.
      simulatedSubsidy = 0n;
      const { batch } = await (submitter as any).findProfitableJobs(portalConfig(), [
        provenJob('a', { tip: 150_000n }),
      ]);

      expect(batch).toHaveLength(0);
      // The pre-screen simulation always runs, to catch Portal-call reverts. It runs first and without a gas
      // price; the quoting simulations that follow pin one.
      expect((simulateProcessWithdrawals.mock.calls[0][1] as any)?.gasPrice).toBeUndefined();
    });

    it('treats explicitly-undefined policy fields as unset, falling back to the defaults', async () => {
      const submitter = makeSubmitter();
      const { batch } = await (submitter as any).findProfitableJobs(
        portalConfig({
          minBatchProfit: undefined,
          minBatchProfitMarginBps: undefined,
        }),
        [provenJob('a', { tip: 300_000n })],
      );

      // Identical to an empty policy: default zero thresholds, so the 300k tip clears the 200k gas cost.
      expect(batch).toHaveLength(1);
    });
  });

  describe('evaluatePortal', () => {
    it('deletes already-consumed jobs and emits the rest as a candidate batch', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const consumed = await seed('proven', { leafId: 1n });
      const pending = await seed('proven', { leafId: 2n });
      // Only the first job's leaf reads as consumed.
      const consumedByLeaf = new Set([1n]);
      hasMessageBeenConsumedAtEpoch.mockImplementation((...args: any[]) =>
        Promise.resolve(consumedByLeaf.has(args[1])),
      );

      await (submitter as any).evaluatePortal(portalConfig(), [consumed, pending]);

      expect(addBatch).toHaveBeenCalledTimes(1);
      const emitted = addBatch.mock.calls[0][0];
      expect(emitted).toHaveLength(1);
      expect(emitted[0].id).toBe(pending.id);

      const remaining = await store.getJobs();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].id).toBe(pending.id);
      expect(remaining[0].status).toBe('candidate');
    });

    it('leaves the evaluated jobs proven when no profitable batch can be formed', async () => {
      const submitter = makeSubmitter();
      // Gas cost dwarfs the tip, so even the highest-tip candidate misses the profit floor and the batch is empty.
      networkGasPriceWei = 100n;
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });

      await (submitter as any).evaluatePortal(portalConfig(), [job]);

      expect(addBatch).not.toHaveBeenCalled();
      // The job stays proven with its budget intact; pollPortal is what holds the unchanged set out of re-pricing.
      const [untouched] = await store.getJobs();
      expect(untouched.status).toBe('proven');
      expect(untouched.retries).toBe(0);
    });

    it('parks a withdrawal below the operator minimum tip as unqualified, without any Pool simulation', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const healthy = await seed('proven', { leafId: 1n, tip: 300_000n });
      const underTipped = await seed('proven', { leafId: 2n, tip: 5n });

      await (submitter as any).evaluatePortal(portalConfig({ minWithdrawalTip: 100n }), [healthy, underTipped]);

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
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const healthy = await seed('proven', { leafId: 1n, tip: 300_000n });
      const reverting = await seed('proven', { leafId: 2n, tip: 200_000n });
      // Mini-Pool where the 200k-tip entry's Portal call reverts.
      simulateProcessWithdrawals.mockImplementation(poolSimulation(tip => tip !== 200_000n));

      await (submitter as any).evaluatePortal(portalConfig(), [healthy, reverting]);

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
      const submitter = makeSubmitter(undefined, { maxRetries: 0, allowUnprofitable: true });
      const reverting = await seed('proven', { leafId: 1n, tip: 200_000n });
      simulateProcessWithdrawals.mockResolvedValue({ result: [[{ success: false }], 0n] });

      await (submitter as any).evaluatePortal(portalConfig(), [reverting]);

      const failed = (await store.getJobs()).find(job => job.id === reverting.id)!;
      expect(failed.status).toBe('failed');
      expect((failed as any).failureReason).toContain('pre-screen');
    });

    it('retries a Portal-reverting withdrawal even when the remaining batch is unprofitable', async () => {
      const submitter = makeSubmitter();
      // The healthy job alone cannot cover gas, so the batch comes back empty; the reverting job must still burn a
      // retry rather than being left in the proven set to be re-selected forever.
      networkGasPriceWei = 100n;
      const unprofitable = await seed('proven', { leafId: 1n, tip: 300_000n });
      const reverting = await seed('proven', { leafId: 2n, tip: 200_000n });
      simulateProcessWithdrawals.mockImplementation(poolSimulation(tip => tip !== 200_000n));

      await (submitter as any).evaluatePortal(portalConfig(), [unprofitable, reverting]);

      expect(addBatch).not.toHaveBeenCalled();
      const jobs = await store.getJobs();
      const retried = jobs.find(job => job.id === reverting.id)!;
      expect(retried.status).toBe('retrying');
      expect(retried.retries).toBe(1);
      expect(jobs.find(job => job.id === unprofitable.id)!.status).toBe('proven');
    });

    it('bounds the pre-screen to the batch item cap, leaving overflow candidates for later rounds', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      // One more candidate than a batch can hold, tips descending so the last one is the overflow.
      const candidates = [];
      for (let i = 0; i <= MAX_ITEMS_PER_BATCH; i++) {
        candidates.push(await seed('proven', { leafId: BigInt(i + 1), tip: BigInt(1_000_000 - i) }));
      }
      const overflow = candidates[candidates.length - 1];

      await (submitter as any).evaluatePortal(portalConfig(), candidates);

      // Only a batch's worth of the top tips is simulated; the overflow job stays proven for the next round.
      expect(simulateProcessWithdrawals).toHaveBeenCalledTimes(1);
      expect((simulateProcessWithdrawals.mock.calls[0][0] as any)[2]).toHaveLength(MAX_ITEMS_PER_BATCH);
      expect(addBatch.mock.calls[0][0]).toHaveLength(MAX_ITEMS_PER_BATCH);
      expect((await store.getJobs()).find(job => job.id === overflow.id)!.status).toBe('proven');
    });

    it('rolls candidates back to proven when handing the batch to the publisher fails, so the poller is not wedged', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });
      addBatch.mockImplementationOnce(() => {
        throw new Error('publisher rejected batch');
      });

      await (submitter as any).evaluatePortal(portalConfig(), [job]);

      // An orphaned 'candidate' row would make pollPortal wait forever for a batch the publisher never got.
      const [restored] = await store.getJobs();
      expect(restored.status).toBe('proven');

      // The next round retries the same batch successfully.
      await (submitter as any).evaluatePortal(portalConfig(), [restored as any]);
      expect(addBatch).toHaveBeenCalledTimes(2);
      expect((await store.getJobs())[0].status).toBe('candidate');
    });

    it('recovers from a partial candidate write by rolling the whole batch back to proven', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const a = await seed('proven', { leafId: 1n, tip: 300_000n });
      const b = await seed('proven', { leafId: 2n, tip: 250_000n });
      // A store without atomic writes: the first update call flips one row, then dies.
      const realUpdate = store.updateJobs.bind(store);
      jest.spyOn(store, 'updateJobs').mockImplementationOnce(async jobs => {
        await realUpdate([jobs[0]]);
        throw new Error('storage write failed');
      });

      await (submitter as any).evaluatePortal(portalConfig(), [a, b]);

      expect(addBatch).not.toHaveBeenCalled();
      const statuses = (await store.getJobs()).map(job => job.status);
      expect(statuses).toEqual(['proven', 'proven']);
    });

    it('surfaces a selection failure and leaves the candidate set proven', async () => {
      const submitter = makeSubmitter();
      // A revert the per-op filter does not predict (e.g. a subsidy-submitter revert): selection fails as a whole.
      estimateGas.mockRejectedValue(new Error('SubsidyManager__Reverted'));
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });

      await expect((submitter as any).evaluatePortal(portalConfig(), [job])).rejects.toThrow(
        'SubsidyManager__Reverted',
      );

      expect(addBatch).not.toHaveBeenCalled();
      // The set is untouched, which is what lets pollPortal recognise it and back off instead of hot-looping.
      expect((await store.getJobs())[0].status).toBe('proven');
    });

    it('emits nothing when every job has already been consumed', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const a = await seed('proven', { leafId: 1n });
      const b = await seed('proven', { leafId: 2n });
      hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);

      await (submitter as any).evaluatePortal(portalConfig(), [a, b]);

      expect(addBatch).not.toHaveBeenCalled();
      expect(await store.getJobs()).toHaveLength(0);
    });
  });

  describe('pollPortal', () => {
    it('evaluates a portal whose jobs are all proven', async () => {
      const submitter = makeSubmitter();
      const evalSpy = jest.spyOn(submitter as any, 'evaluatePortal').mockResolvedValue(undefined);
      await seed('proven', { leafId: 1n });

      await (submitter as any).pollPortal(portalConfig());

      expect(evalSpy).toHaveBeenCalledTimes(1);
    });

    it('skips a re-poll of an unchanged proven set inside the backoff window', async () => {
      const submitter = makeSubmitter();
      const evalSpy = jest.spyOn(submitter as any, 'evaluatePortal').mockResolvedValue(undefined);
      await seed('proven', { leafId: 1n });

      await (submitter as any).pollPortal(portalConfig());
      await (submitter as any).pollPortal(portalConfig());

      // Selection is deterministic, so the second poll would reach the same verdict on the same input.
      expect(evalSpy).toHaveBeenCalledTimes(1);
    });

    it('evaluates an unchanged proven set again once the backoff has elapsed', async () => {
      const submitter = makeSubmitter();
      const evalSpy = jest.spyOn(submitter as any, 'evaluatePortal').mockResolvedValue(undefined);
      await seed('proven', { leafId: 1n });

      await (submitter as any).pollPortal(portalConfig());
      advanceClockPastBackoff();
      await (submitter as any).pollPortal(portalConfig());

      expect(evalSpy).toHaveBeenCalledTimes(2);
    });

    it('re-prices the whole proven set — backed-off jobs included — as soon as a fresh job joins it', async () => {
      const submitter = makeSubmitter();
      const evalSpy = jest.spyOn(submitter as any, 'evaluatePortal').mockResolvedValue(undefined);
      const backedOff = await seed('proven', { leafId: 1n });
      await (submitter as any).pollPortal(portalConfig());
      const fresh = await seed('proven', { leafId: 2n });

      await (submitter as any).pollPortal(portalConfig());

      // A changed set is new input, so the backoff does not apply. The earlier job is priced alongside the fresh
      // one, not filtered out: a set that clears the floor only in aggregate must never be split up.
      expect(evalSpy).toHaveBeenCalledTimes(2);
      const evaluated = (evalSpy.mock.calls[1][1] as ProvenWithdrawalJob[]).map(j => j.id).sort();
      expect(evaluated).toEqual([backedOff.id, fresh.id].sort());
    });

    it('batches two jobs unprofitable alone but profitable together, across a deferral', async () => {
      const submitter = makeSubmitter();
      // Constant 200k per-batch gas: a lone 150k tip misses the floor, but two together clear it.
      estimateGas.mockResolvedValue(200_000n);
      await seed('proven', { leafId: 1n, tip: 150_000n });

      // Poll 1: group 1 alone is unprofitable, so nothing is submitted and the Portal backs off.
      await (submitter as any).pollPortal(portalConfig());
      expect(addBatch).not.toHaveBeenCalled();

      // Group 2 arrives while group 1 is still inside its backoff window.
      await seed('proven', { leafId: 2n, tip: 150_000n });

      // Poll 2: the fresh job re-prices the whole set, so the two combine into a profitable batch rather than
      // leapfrogging on offset backoffs and starving forever.
      await (submitter as any).pollPortal(portalConfig());
      expect(addBatch).toHaveBeenCalledTimes(1);
      expect(addBatch.mock.calls[0][0]).toHaveLength(2);
    });

    it('waits (skips evaluation) while any candidate is still in flight', async () => {
      const submitter = makeSubmitter();
      const evalSpy = jest.spyOn(submitter as any, 'evaluatePortal').mockResolvedValue(undefined);
      await seed('proven', { leafId: 1n });
      await seed('candidate', { leafId: 2n });

      await (submitter as any).pollPortal(portalConfig());

      expect(evalSpy).not.toHaveBeenCalled();
    });

    it('reports a failed evaluation via onError and keeps polling instead of shutting down', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      await seed('proven', { leafId: 1n });
      // The gas estimation fails on the first poll only (e.g. a transient RPC error).
      estimateGas.mockRejectedValueOnce(new Error('rpc down'));

      await (submitter as any).pollPortal(portalConfig());
      expect(onError).toHaveBeenCalledTimes(1);
      expect(addBatch).not.toHaveBeenCalled();

      // The failed poll still backed the set off, so a persistent failure cannot hot-loop. Once that lapses the
      // next poll succeeds: the submitter was not shut down by the earlier failure.
      await (submitter as any).pollPortal(portalConfig());
      expect(addBatch).not.toHaveBeenCalled();
      advanceClockPastBackoff();
      await (submitter as any).pollPortal(portalConfig());
      expect(addBatch).toHaveBeenCalledTimes(1);
    });
  });
});
