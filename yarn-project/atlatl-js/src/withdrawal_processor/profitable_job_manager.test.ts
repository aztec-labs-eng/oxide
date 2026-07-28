import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { L1_TRANSACTION_GAS_CAP } from '../types.js';
import { ProfitableJobManager } from './profitable_job_manager.js';
import {
  BatchingPolicy,
  CandidateWithdrawalJob,
  PortalConfig,
  PortalContext,
  ProvenWithdrawalJob,
  RewardFloors,
} from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';

const DEFERRAL_BACKOFF_MS = 30_000;

describe('ProfitableJobManager', () => {
  let store: InMemoryWithdrawalJobStore;
  let context: PortalContext;
  let gasMultiplier: bigint;
  let maxGasPriceWei: bigint | undefined;
  let estimateGas: jest.Mock<() => Promise<bigint>>;
  let simulateAllowingSkip: jest.Mock<(args: any) => Promise<{ result: { success: boolean }[] }>>;
  let quoteBatch: jest.Mock<(...args: any[]) => Promise<{ subsidy: bigint }>>;
  let getGasCost: jest.Mock<(gas: bigint) => Promise<bigint>>;
  let getNativeTokenPrice: jest.Mock<(value: bigint) => Promise<bigint>>;
  let hasMessageBeenConsumedAtEpoch: jest.Mock<() => Promise<boolean>>;
  let addBatch: jest.Mock<(jobs: CandidateWithdrawalJob[], floors: RewardFloors) => void>;
  let onError: jest.Mock<(error: unknown) => void>;

  const defaultPolicy: BatchingPolicy = {
    minWithdrawalTip: 0n,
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
    subsidyModel: {
      quoteBatch: (...args: any[]) => quoteBatch(...args),
      getMaxGasPriceWei: () => Promise.resolve(maxGasPriceWei),
    },
    policy,
  });

  const makeManager = (priceOracle?: object, opts: { allowSkip?: boolean; maxRetries?: number } = {}) =>
    new ProfitableJobManager({
      portals: [],
      store,
      outbox: {
        hasMessageBeenConsumedAtEpoch: (...args: any[]) => (hasMessageBeenConsumedAtEpoch as any)(...args),
      } as any,
      pool: {
        getContract: () => ({
          estimateGas: { processWithdrawalsAllowingSkip: estimateGas, processWithdrawals: estimateGas },
          simulate: { processWithdrawalsAllowingSkip: simulateAllowingSkip },
        }),
      } as any,
      senderAddress: EthAddress.random(),
      priceOracle: (priceOracle ?? {
        getGasCost,
        getNativeTokenPrice,
        getTokenPrice: (_t: EthAddress, v: bigint) => Promise.resolve(v),
        getTokenAmountForNative: (_t: EthAddress, v: bigint, _roundUp: boolean) => Promise.resolve(v),
      }) as any,
      transactionPolicy: { allowSkip: opts.allowSkip ?? true, maxBatchGas: L1_TRANSACTION_GAS_CAP },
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
    gasMultiplier = 1n;
    maxGasPriceWei = undefined;
    estimateGas = jest.fn(() => Promise.resolve(200_000n));
    // Zero-subsidy mini-Pool: an entry succeeds iff its tip alone clears the per-op floor the caller passed.
    simulateAllowingSkip = jest.fn((args: any) => {
      const [, , withdrawals, floors] = args;
      return Promise.resolve({
        result: withdrawals.map((w: any) => ({ success: BigInt(w.subsidyContext.tip) >= BigInt(floors.perOp) })),
      });
    });
    quoteBatch = jest.fn(() => Promise.resolve({ subsidy: 0n }));
    getGasCost = jest.fn((gas: bigint) => Promise.resolve(gas * gasMultiplier));
    getNativeTokenPrice = jest.fn((value: bigint) => Promise.resolve(value));
    hasMessageBeenConsumedAtEpoch = jest.fn(() => Promise.resolve(false));
    addBatch = jest.fn();
    onError = jest.fn();
  });

  describe('findProfitableJobs', () => {
    it('quotes and prices at the subsidy model ceiling when it exceeds the network estimate', async () => {
      maxGasPriceWei = 5n;
      const manager = makeManager();

      await (manager as any).findProfitableJobs(portalConfig({ allowUnprofitable: false }), [
        provenJob('a', { tip: 2_000_000n }),
      ]);

      expect(quoteBatch).toHaveBeenCalledWith(expect.anything(), { gasPriceWei: 5n, allowingSkip: true });
      expect(getNativeTokenPrice).toHaveBeenCalledWith(1_000_000n);
    });

    it('never quotes below the network estimate when the model ceiling is lower', async () => {
      gasMultiplier = 10n;
      maxGasPriceWei = 5n;
      const manager = makeManager();

      await (manager as any).findProfitableJobs(portalConfig({ allowUnprofitable: false }), [
        provenJob('a', { tip: 3_000_000n }),
      ]);

      expect(quoteBatch).toHaveBeenCalledWith(expect.anything(), { gasPriceWei: 10n, allowingSkip: true });
    });

    it('with allowUnprofitable, skips all price and subsidy queries and pins only the configured floors', async () => {
      const manager = makeManager();
      const { batch, floors } = await (manager as any).findProfitableJobs(
        portalConfig({ allowUnprofitable: true, minWithdrawalReward: 7n, minBatchReward: 11n }),
        [provenJob('a')],
      );

      expect(batch).toHaveLength(1);
      expect(quoteBatch).not.toHaveBeenCalled();
      expect(getGasCost).not.toHaveBeenCalled();
      expect(floors).toEqual({ perOp: 7n, batch: 11n });
    });

    it('returns an empty batch (unprofitable) when even the top candidate cannot cover gas', async () => {
      const manager = makeManager();
      // A lone 150k tip cannot cover the 200k gas cost without a subsidy.
      quoteBatch.mockResolvedValue({ subsidy: 0n });
      const { batch } = await (manager as any).findProfitableJobs(portalConfig({ allowUnprofitable: false }), [
        provenJob('a', { tip: 150_000n }),
      ]);

      expect(batch).toHaveLength(0);
      // The pre-screen simulation runs even with no floor configured, to catch Portal-call reverts.
      expect(simulateAllowingSkip).toHaveBeenCalledTimes(1);
    });

    it('treats explicitly-undefined policy fields as unset, falling back to the defaults', async () => {
      const manager = makeManager();
      const { batch, floors } = await (manager as any).findProfitableJobs(
        portalConfig({
          allowUnprofitable: false,
          minBatchReward: undefined,
          minBatchProfit: undefined,
          minBatchProfitMarginBps: undefined,
        }),
        [provenJob('a', { tip: 300_000n })],
      );

      // Identical to an empty policy: default zero thresholds, floor at the 200k gas break-even.
      expect(batch).toHaveLength(1);
      expect(floors).toEqual({ perOp: 0n, batch: 200_000n });
    });

    it('pins the batch reward floor at the policy break-even: gas cost plus min batch profit', async () => {
      const manager = makeManager();
      // Identity oracle: gas cost = estimateGas * gasMultiplier = 200k; token units == native units.
      const { batch, floors } = await (manager as any).findProfitableJobs(
        portalConfig({ allowUnprofitable: false, minBatchProfit: 50_000n }),
        [provenJob('a', { tip: 300_000n })],
      );

      expect(batch).toHaveLength(1); // 300k reward clears 200k gas + 50k min profit
      expect(floors.batch).toBe(250_000n); // 200k gas cost + 50k min batch profit, in token units
    });

    it('raises the batch floor to cover the min profit margin', async () => {
      const manager = makeManager();
      // 20% margin ⇒ reward must be at least gasCost * 10000 / (10000 - 2000) = 200k * 1.25 = 250k.
      const { floors } = await (manager as any).findProfitableJobs(
        portalConfig({ allowUnprofitable: false, minBatchProfitMarginBps: 2_000n }),
        [provenJob('a', { tip: 300_000n })],
      );

      expect(floors.batch).toBe(250_000n);
    });

    it('caps the floor at the selection-time reward when conversion round-up overshoots it', async () => {
      // Non-identity oracle: native trades at 10 quote units, the token at 3. Converting the floor back to the
      // token round-trips through the native leg with two ceilings, so it can overshoot a marginal reward.
      const manager = makeManager({
        getGasCost,
        getNativeTokenPrice: (v: bigint) => Promise.resolve(v * 10n),
        getTokenPrice: (_t: EthAddress, v: bigint) => Promise.resolve(v * 3n),
        getTokenAmountForNative: (_t: EthAddress, nv: bigint, _up: boolean) => Promise.resolve((nv * 10n + 2n) / 3n),
      });

      // gasValue = 200k gas * 10 = 2M quote; with minBatchProfit 5 the floor solves to 2,000,005 quote. A
      // 666,669-token tip clears selection (profit = 3 * 666,669 - 2M = 7 >= 5), but the double-rounded floor
      // computes to 666,670 tokens — above the reward. Uncapped, the pinned floor would revert the very batch
      // that just cleared.
      const { batch, floors } = await (manager as any).findProfitableJobs(
        portalConfig({ allowUnprofitable: false, minBatchProfit: 5n }),
        [provenJob('a', { tip: 666_669n })],
      );

      expect(batch).toHaveLength(1);
      expect(floors.batch).toBe(666_669n);
    });

    it('floors the batch at the configured minimum when it exceeds the policy break-even', async () => {
      const manager = makeManager();
      // Configured minBatchReward (280k) dominates the 200k gas break-even but stays under the 300k reward, so it
      // wins without making the batch itself unprofitable.
      const { floors } = await (manager as any).findProfitableJobs(
        portalConfig({ allowUnprofitable: false, minBatchReward: 280_000n }),
        [provenJob('a', { tip: 300_000n })],
      );

      expect(floors.batch).toBe(280_000n);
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

    it('defers the evaluated jobs when no profitable batch can be formed', async () => {
      const manager = makeManager();
      // Gas cost dwarfs the tip, so even the highest-tip candidate misses the profit floor and the batch is empty.
      gasMultiplier = 100n;
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });

      const before = Date.now();
      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: false }), [job]);

      expect(addBatch).not.toHaveBeenCalled();
      // The job stays proven with its budget intact but is backed off, so it is not re-priced every poll.
      const [deferred] = await store.getJobs();
      expect(deferred.status).toBe('proven');
      expect(deferred.retries).toBe(0);
      expect(deferred.deferredUntil).toBeGreaterThanOrEqual(before + DEFERRAL_BACKOFF_MS);
    });

    it('in strict mode, parks a below-floor withdrawal and still emits the eligible one', async () => {
      const manager = makeManager(undefined, { allowSkip: false });
      // Mirror the strict Pool: revert the whole batch if any op's tip misses the per-op floor. Without the
      // off-chain filter, the poisoned candidate makes every quote throw and nothing is ever emitted.
      estimateGas.mockImplementation(((args: any) => {
        const [, , withdrawals, floors] = args;
        if (withdrawals.some((w: any) => BigInt(w.subsidyContext.tip) < BigInt(floors.perOp))) {
          return Promise.reject(new Error('Pool__ProcessorRewardBelowFloor'));
        }
        return Promise.resolve(200_000n);
      }) as any);
      const healthy = await seed('proven', { leafId: 1n, tip: 300_000n });
      const belowFloor = await seed('proven', { leafId: 2n, tip: 5n });

      const before = Date.now();
      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: false, minWithdrawalReward: 100n }), [
        healthy,
        belowFloor,
      ]);

      // The healthy withdrawal is batched; the below-floor one is backed off instead of jamming selection.
      expect(addBatch).toHaveBeenCalledTimes(1);
      const emitted = addBatch.mock.calls[0][0];
      expect(emitted).toHaveLength(1);
      expect(emitted[0].id).toBe(healthy.id);
      const parked = (await store.getJobs()).find(job => job.id === belowFloor.id)!;
      expect(parked.status).toBe('proven');
      expect(parked.deferredUntil).toBeGreaterThanOrEqual(before + DEFERRAL_BACKOFF_MS);
    });

    it('in allow-skip mode, also parks a below-floor withdrawal: the Pool would skip it unpaid while its tip inflated the selection-time reward', async () => {
      const manager = makeManager();
      const healthy = await seed('proven', { leafId: 1n, tip: 300_000n });
      const belowFloor = await seed('proven', { leafId: 2n, tip: 5n });

      const before = Date.now();
      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true, minWithdrawalReward: 100n }), [
        healthy,
        belowFloor,
      ]);

      expect(addBatch).toHaveBeenCalledTimes(1);
      const emitted = addBatch.mock.calls[0][0];
      expect(emitted).toHaveLength(1);
      expect(emitted[0].id).toBe(healthy.id);
      const parked = (await store.getJobs()).find(job => job.id === belowFloor.id)!;
      expect(parked.status).toBe('proven');
      expect(parked.deferredUntil).toBeGreaterThanOrEqual(before + DEFERRAL_BACKOFF_MS);
    });

    it('keeps an under-tipped withdrawal whose on-chain subsidy lifts it over the per-op floor', async () => {
      const manager = makeManager();
      // Mini-Pool with a 96-token per-op subsidy: tip 5 clears the 100 floor (5 + 96 >= 100), tip 3 does not.
      simulateAllowingSkip.mockImplementation((args: any) => {
        const [, , withdrawals, floors] = args;
        return Promise.resolve({
          result: withdrawals.map((w: any) => ({
            success: BigInt(w.subsidyContext.tip) + 96n >= BigInt(floors.perOp),
          })),
        });
      });
      const subsidized = await seed('proven', { leafId: 1n, tip: 5n });
      const skipped = await seed('proven', { leafId: 2n, tip: 3n });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true, minWithdrawalReward: 100n }), [
        subsidized,
        skipped,
      ]);

      // Tip-only filtering would park both; the Pool's own verdict keeps the subsidized one.
      expect(addBatch).toHaveBeenCalledTimes(1);
      const emitted = addBatch.mock.calls[0][0];
      expect(emitted).toHaveLength(1);
      expect(emitted[0].id).toBe(subsidized.id);
      const parked = (await store.getJobs()).find(job => job.id === skipped.id)!;
      expect(parked.deferredUntil).toBeGreaterThanOrEqual(Date.now());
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
      expect(simulateAllowingSkip).toHaveBeenCalledTimes(1);
      expect((simulateAllowingSkip.mock.calls[0][0] as any)[2]).toHaveLength(1);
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
      simulateAllowingSkip.mockImplementation((args: any) => {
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
      const manager = makeManager(undefined, { maxRetries: 0 });
      const reverting = await seed('proven', { leafId: 1n, tip: 200_000n });
      simulateAllowingSkip.mockResolvedValue({ result: [{ success: false }] });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: true }), [reverting]);

      const failed = (await store.getJobs()).find(job => job.id === reverting.id)!;
      expect(failed.status).toBe('failed');
      expect((failed as any).failureReason).toContain('pre-screen');
    });

    it('retries a Portal-reverting withdrawal even when the remaining batch is unprofitable', async () => {
      const manager = makeManager();
      // The healthy job alone cannot cover gas, so the batch comes back empty; the reverting job must still burn a
      // retry rather than joining the blanket deferral (which would re-select the identical set forever).
      gasMultiplier = 100n;
      const unprofitable = await seed('proven', { leafId: 1n, tip: 300_000n });
      const reverting = await seed('proven', { leafId: 2n, tip: 200_000n });
      simulateAllowingSkip.mockImplementation((args: any) => {
        const [, , withdrawals] = args;
        return Promise.resolve({
          result: withdrawals.map((w: any) => ({ success: BigInt(w.subsidyContext.tip) !== 200_000n })),
        });
      });

      await (manager as any).evaluatePortal(portalConfig({ allowUnprofitable: false }), [unprofitable, reverting]);

      expect(addBatch).not.toHaveBeenCalled();
      const jobs = await store.getJobs();
      const retried = jobs.find(job => job.id === reverting.id)!;
      expect(retried.status).toBe('retrying');
      expect(retried.retries).toBe(1);
      expect(retried.deferredUntil).toBeUndefined();
      const deferred = jobs.find(job => job.id === unprofitable.id)!;
      expect(deferred.status).toBe('proven');
      expect(deferred.deferredUntil).toBeGreaterThanOrEqual(Date.now());
    });

    it('bounds the floor pre-screen to the batch item cap, leaving overflow candidates unstamped for later rounds', async () => {
      const manager = makeManager();
      const first = await seed('proven', { leafId: 1n, tip: 300_000n });
      const second = await seed('proven', { leafId: 2n, tip: 200_000n });
      const overflow = await seed('proven', { leafId: 3n, tip: 100_000n });

      await (manager as any).evaluatePortal(
        portalConfig({ allowUnprofitable: true, minWithdrawalReward: 100n, maxItemsPerBatch: 2 }),
        [first, second, overflow],
      );

      // Only the top-2 tips are simulated and batched; the overflow job keeps no backoff so the next round picks
      // it up as soon as this batch settles.
      expect(simulateAllowingSkip).toHaveBeenCalledTimes(1);
      expect((simulateAllowingSkip.mock.calls[0][0] as any)[2]).toHaveLength(2);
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
      const manager = makeManager(undefined, { allowSkip: false });
      // A revert the per-op filter does not predict (e.g. a subsidy-manager revert): selection fails as a whole.
      estimateGas.mockRejectedValue(new Error('SubsidyManager__Reverted'));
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
      expect(addBatch).not.toHaveBeenCalled();

      // Group 2 arrives while group 1 is still inside its backoff window.
      await seed('proven', { leafId: 2n, tip: 150_000n });

      // Poll 2: the fresh job re-prices the whole set, so the two combine into a profitable batch rather than
      // leapfrogging on offset backoffs and starving forever.
      await (manager as any).pollPortal(portalConfig({ allowUnprofitable: false }));
      expect(addBatch).toHaveBeenCalledTimes(1);
      expect(addBatch.mock.calls[0][0]).toHaveLength(2);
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
      estimateGas.mockRejectedValueOnce(new Error('rpc down'));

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
