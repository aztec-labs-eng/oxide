import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { OxidePortalAbi } from '@oxide/l1-contracts';
import type { WithdrawArgs } from '@oxide/l1-contracts/deposit_router.js';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { decodeFunctionData, maxUint256 } from 'viem';

import { MAX_ITEMS_PER_BATCH } from '../batch_selection.js';
import { ProfitableJobSubmitter } from './profitable_job_submitter.js';
import { CandidateWithdrawalJob, PortalConfig, PortalContext, ProvenWithdrawalJob, WithdrawalPolicy } from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';

const DEFERRAL_BACKOFF_MS = 30_000;

const fakeProcessArgs = (processorTip: bigint): WithdrawArgs => ({
  content: {
    recipient: '0x0000000000000000000000000000000000000001',
    amount: 0n,
    processorTip,
    proverTip: 0n,
    randomness: 0n,
  },
  epochNumber: 0n,
  numCheckpointsInEpoch: 0n,
  leafIndex: 0n,
  path: [],
  checkpointNumber: 0n,
  withdrawalId: '0x0000000000000000000000000000000000000000000000000000000000000000',
  teeSignature: '0x',
});

/** Pin the clock past a Portal's backoff window so the next poll re-evaluates an unchanged set. */
const advanceClockPastBackoff = () => {
  const resumeAt = Date.now() + DEFERRAL_BACKOFF_MS;
  jest.spyOn(Date, 'now').mockReturnValue(resumeAt);
};

describe('ProfitableJobSubmitter', () => {
  let store: InMemoryWithdrawalJobStore;
  let context: PortalContext;
  let networkGasPriceWei: bigint;
  let estimateGas: jest.Mock<(args: any, options?: any) => Promise<bigint>>;
  let simulateProcessWithdrawal: jest.Mock<(args: any, options?: any) => Promise<{ result: any }>>;
  let getEffectiveGasPriceWei: jest.Mock<() => Promise<bigint>>;
  let weiToUSD: jest.Mock<(wei: bigint) => Promise<bigint>>;
  let hasMessageBeenConsumedAtEpoch: jest.Mock<() => Promise<boolean>>;
  let addJob: jest.Mock<(job: CandidateWithdrawalJob) => void>;
  let onError: jest.Mock<(error: unknown) => void>;

  const defaultPolicy: WithdrawalPolicy = {
    minWithdrawalTip: 0n,
    minWithdrawalProfit: 0n,
    minWithdrawalProfitMarginBps: 0n,
  };

  const poolSimulation =
    (succeeds: (tip: bigint) => boolean) =>
    (args: any): Promise<{ result: any }> => {
      const decoded = decodeFunctionData({ abi: OxidePortalAbi, data: args[1] });
      const tip = BigInt((decoded.args![0] as WithdrawArgs).content.processorTip);
      if (!succeeds(tip)) {
        return Promise.reject(new Error('Portal call reverted'));
      }
      return Promise.resolve({ result: tip });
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
      l1Recipient: EthAddress.random(),
      processorTip: opts.tip ?? 300_000n,
      proverTip: 10n,
      withdrawalIndex: 0,
      messageHash: Fr.random(),
      messageIndexInTx: 0,
      leafId: opts.leafId ?? 1n,
      membershipWitness: { leafIndex: 0n, siblingPath: { pathSize: 10 } } as any,
    },
    processArgs: fakeProcessArgs(opts.tip ?? 300_000n),
    updatedAt: 0,
    retries: 0,
  });

  const portalConfig = (policy: Partial<WithdrawalPolicy> = {}): PortalConfig => ({
    context,
    adaptor: { decodeMessages: () => [], buildProcessArgs: () => ({ status: 'error' }) },
    policy,
  });

  const makeSubmitter = (priceOracle?: object, opts: { maxRetries?: number; allowUnprofitable?: boolean } = {}) =>
    new ProfitableJobSubmitter({
      portals: [],
      store,
      outbox: {
        hasMessageBeenConsumedAtEpoch: (...args: any[]) => (hasMessageBeenConsumedAtEpoch as any)(...args),
      } as any,
      plainWithdrawalExecutor: EthAddress.random(),
      client: {
        simulateContract: ({ args, ...options }: any) => simulateProcessWithdrawal(args, options),
        estimateContractGas: ({ args, ...options }: any) => estimateGas(args, options),
      } as any,
      senderAddress: EthAddress.random(),
      priceOracle: (priceOracle ?? { weiToUSD }) as any,
      getEffectiveGasPriceWei,
      defaultWithdrawalPolicy: defaultPolicy,
      allowUnprofitable: opts.allowUnprofitable ?? false,
      intervalMs: 1_000_000,
      deferralBackoffMs: DEFERRAL_BACKOFF_MS,
      maxRetries: opts.maxRetries ?? 50,
      publisher: { addJob },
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
            l1Recipient: EthAddress.random(),
            processorTip: opts.tip ?? 300_000n,
            proverTip: 10n,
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
      processArgs: fakeProcessArgs(opts.tip ?? 300_000n),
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
    // Mini-Portal: every job's call succeeds unless a test overrides this.
    simulateProcessWithdrawal = jest.fn(poolSimulation(() => true));
    getEffectiveGasPriceWei = jest.fn(() => Promise.resolve(networkGasPriceWei));
    weiToUSD = jest.fn((wei: bigint) => Promise.resolve(wei));
    hasMessageBeenConsumedAtEpoch = jest.fn(() => Promise.resolve(false));
    addJob = jest.fn();
    onError = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('findProfitableJobs', () => {
    it('quotes and prices each job at the network gas estimate', async () => {
      networkGasPriceWei = 10n;
      const submitter = makeSubmitter();

      await (submitter as any).findProfitableJobs(portalConfig(), [provenJob('a', { tip: 2_000_000n })]);

      expect((estimateGas.mock.calls[0][1] as any).gasPrice).toBe(10n);
      expect(weiToUSD).toHaveBeenCalledWith(200_000n * 10n);
    });

    it('prices the executor gas estimate directly', async () => {
      const submitter = makeSubmitter();

      await (submitter as any).findProfitableJobs(portalConfig(), [provenJob('a', { tip: 2_000_000n })]);

      expect(weiToUSD).toHaveBeenCalledWith(200_000n);
    });

    it('keeps a job that covers its gas and drops one that does not', async () => {
      const submitter = makeSubmitter();

      const { profitable } = await (submitter as any).findProfitableJobs(portalConfig(), [
        provenJob('fat', { tip: 2_000_000n }),
        provenJob('dust', { tip: 100_000n, leafId: 2n }),
      ]);

      expect(profitable.map((job: any) => job.id)).toEqual(['fat']);
    });

    it('with allowUnprofitable, skips profit pricing but still prices the gas estimate', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const { profitable } = await (submitter as any).findProfitableJobs(portalConfig(), [provenJob('a')]);

      expect(profitable).toHaveLength(1);
      expect(weiToUSD).not.toHaveBeenCalled();
      expect(estimateGas.mock.calls[0][1]).toMatchObject({ gasPrice: networkGasPriceWei });
    });

    it('estimates gas at the job gas price, with the sender balance overridden', async () => {
      networkGasPriceWei = 10n;
      const submitter = makeSubmitter();

      await (submitter as any).findProfitableJobs(portalConfig(), [provenJob('a', { tip: 2_000_000n })]);

      const [, options] = estimateGas.mock.calls[0] as [unknown, any];
      expect(options.gasPrice).toBe(10n);
      expect(options.stateOverride).toEqual([{ address: options.account, balance: maxUint256 }]);
    });

    it('returns no profitable jobs when even the top candidate cannot cover gas', async () => {
      const submitter = makeSubmitter();
      // A lone 150k tip cannot cover the 200k gas cost.
      const { profitable } = await (submitter as any).findProfitableJobs(portalConfig(), [
        provenJob('a', { tip: 150_000n }),
      ]);

      expect(profitable).toHaveLength(0);
      expect((simulateProcessWithdrawal.mock.calls[0][1] as any)?.gasPrice).toBe(networkGasPriceWei);
    });

    it('treats explicitly-undefined policy fields as unset, falling back to the defaults', async () => {
      const submitter = makeSubmitter();
      const { profitable } = await (submitter as any).findProfitableJobs(
        portalConfig({
          minWithdrawalProfit: undefined,
          minWithdrawalProfitMarginBps: undefined,
        }),
        [provenJob('a', { tip: 300_000n })],
      );

      // Identical to an empty policy: default zero thresholds, so the 300k tip clears the 200k gas cost.
      expect(profitable).toHaveLength(1);
    });
  });

  describe('evaluatePortal', () => {
    it('deletes already-consumed jobs and emits the rest as candidates', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const consumed = await seed('proven', { leafId: 1n });
      const pending = await seed('proven', { leafId: 2n });
      // Only the first job's leaf reads as consumed.
      const consumedByLeaf = new Set([1n]);
      hasMessageBeenConsumedAtEpoch.mockImplementation((...args: any[]) =>
        Promise.resolve(consumedByLeaf.has(args[1])),
      );

      await (submitter as any).evaluatePortal(portalConfig(), [consumed, pending]);

      expect(addJob).toHaveBeenCalledTimes(1);
      expect(addJob.mock.calls[0][0].id).toBe(pending.id);

      const remaining = await store.getJobs();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].id).toBe(pending.id);
      expect(remaining[0].status).toBe('candidate');
    });

    it('leaves the evaluated jobs proven when none is profitable', async () => {
      const submitter = makeSubmitter();
      // Gas cost dwarfs the tip, so even the highest-tip candidate misses the profit floor.
      networkGasPriceWei = 100n;
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });

      await (submitter as any).evaluatePortal(portalConfig(), [job]);

      expect(addJob).not.toHaveBeenCalled();
      // The job stays proven with its budget intact; pollPortal is what holds the unchanged set out of re-pricing.
      const [untouched] = await store.getJobs();
      expect(untouched.status).toBe('proven');
      expect(untouched.retries).toBe(0);
    });

    it('parks a withdrawal below the operator minimum tip as unqualified, without any Portal simulation', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const healthy = await seed('proven', { leafId: 1n, tip: 300_000n });
      const underTipped = await seed('proven', { leafId: 2n, tip: 5n });

      await (submitter as any).evaluatePortal(portalConfig({ minWithdrawalTip: 100n }), [healthy, underTipped]);

      // The tip is known off-chain, so the under-tipped job is dropped before the pre-screen ever sees it.
      expect(simulateProcessWithdrawal).toHaveBeenCalledTimes(1);
      expect(addJob).toHaveBeenCalledTimes(1);
      expect(addJob.mock.calls[0][0].id).toBe(healthy.id);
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
      // Mini-Portal where the 200k-tip entry's call reverts.
      simulateProcessWithdrawal.mockImplementation(poolSimulation(tip => tip !== 200_000n));

      await (submitter as any).evaluatePortal(portalConfig(), [healthy, reverting]);

      expect(addJob).toHaveBeenCalledTimes(1);
      expect(addJob.mock.calls[0][0].id).toBe(healthy.id);
      // No floor is configured, so the skip is provably a Portal-call failure: it burns a retry (bounded by the
      // budget) instead of deferring forever, and goes back through the builder for a rebuild.
      const retried = (await store.getJobs()).find(job => job.id === reverting.id)!;
      expect(retried.status).toBe('retrying');
      expect(retried.retries).toBe(1);
    });

    it('tombstones a Portal-reverting withdrawal once its retry budget is exhausted', async () => {
      const submitter = makeSubmitter(undefined, { maxRetries: 0, allowUnprofitable: true });
      const reverting = await seed('proven', { leafId: 1n, tip: 200_000n });
      simulateProcessWithdrawal.mockRejectedValue(new Error('Portal call reverted'));

      await (submitter as any).evaluatePortal(portalConfig(), [reverting]);

      const failed = (await store.getJobs()).find(job => job.id === reverting.id)!;
      expect(failed.status).toBe('failed');
      expect((failed as any).failureReason).toContain('pre-screen');
    });

    it('retries a Portal-reverting withdrawal even when the remaining jobs are unprofitable', async () => {
      const submitter = makeSubmitter();
      // The healthy job cannot cover gas, so nothing is emitted; the reverting job must still burn a retry rather
      // than being left in the proven set to be re-selected forever.
      networkGasPriceWei = 100n;
      const unprofitable = await seed('proven', { leafId: 1n, tip: 300_000n });
      const reverting = await seed('proven', { leafId: 2n, tip: 200_000n });
      simulateProcessWithdrawal.mockImplementation(poolSimulation(tip => tip !== 200_000n));

      await (submitter as any).evaluatePortal(portalConfig(), [unprofitable, reverting]);

      expect(addJob).not.toHaveBeenCalled();
      const jobs = await store.getJobs();
      const retried = jobs.find(job => job.id === reverting.id)!;
      expect(retried.status).toBe('retrying');
      expect(retried.retries).toBe(1);
      expect(jobs.find(job => job.id === unprofitable.id)!.status).toBe('proven');
    });

    it('bounds the pre-screen to the item cap, leaving overflow candidates for later rounds', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      // One more candidate than the cap holds, tips descending so the last one is the overflow.
      const candidates = [];
      for (let i = 0; i <= MAX_ITEMS_PER_BATCH; i++) {
        candidates.push(await seed('proven', { leafId: BigInt(i + 1), tip: BigInt(1_000_000 - i) }));
      }
      const overflow = candidates[candidates.length - 1];

      await (submitter as any).evaluatePortal(portalConfig(), candidates);

      // Only a cap's worth of the top tips is screened; the overflow job stays proven for the next round.
      expect(simulateProcessWithdrawal).toHaveBeenCalledTimes(MAX_ITEMS_PER_BATCH);
      expect(addJob).toHaveBeenCalledTimes(MAX_ITEMS_PER_BATCH);
      expect((await store.getJobs()).find(job => job.id === overflow.id)!.status).toBe('proven');
    });

    it('rolls candidates back to proven when handing a job to the publisher fails, so the poller is not wedged', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });
      addJob.mockImplementationOnce(() => {
        throw new Error('publisher rejected job');
      });

      await (submitter as any).evaluatePortal(portalConfig(), [job]);

      // An orphaned 'candidate' row would make pollPortal wait forever for a job the publisher never got.
      const [restored] = await store.getJobs();
      expect(restored.status).toBe('proven');

      // The next round retries the same job successfully.
      await (submitter as any).evaluatePortal(portalConfig(), [restored as any]);
      expect(addJob).toHaveBeenCalledTimes(2);
      expect((await store.getJobs())[0].status).toBe('candidate');
    });

    it('recovers from a partial candidate write by rolling all staged jobs back to proven', async () => {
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

      expect(addJob).not.toHaveBeenCalled();
      const statuses = (await store.getJobs()).map(job => job.status);
      expect(statuses).toEqual(['proven', 'proven']);
    });

    it('surfaces a gas-estimation failure and leaves the candidate set proven', async () => {
      const submitter = makeSubmitter();
      // A failure past the pre-screen (e.g. a transient RPC error) fails the evaluation as a whole instead of
      // burning the job's retry budget.
      estimateGas.mockRejectedValue(new Error('rpc down'));
      const job = await seed('proven', { leafId: 1n, tip: 300_000n });

      await expect((submitter as any).evaluatePortal(portalConfig(), [job])).rejects.toThrow('rpc down');

      expect(addJob).not.toHaveBeenCalled();
      // The set is untouched, which is what lets pollPortal recognise it and back off instead of hot-looping.
      expect((await store.getJobs())[0].status).toBe('proven');
    });

    it('emits nothing when every job has already been consumed', async () => {
      const submitter = makeSubmitter(undefined, { allowUnprofitable: true });
      const a = await seed('proven', { leafId: 1n });
      const b = await seed('proven', { leafId: 2n });
      hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);

      await (submitter as any).evaluatePortal(portalConfig(), [a, b]);

      expect(addJob).not.toHaveBeenCalled();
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
      // one, so a gas move since its own backoff still benefits it.
      expect(evalSpy).toHaveBeenCalledTimes(2);
      const evaluated = (evalSpy.mock.calls[1][1] as ProvenWithdrawalJob[]).map(j => j.id).sort();
      expect(evaluated).toEqual([backedOff.id, fresh.id].sort());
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
      expect(addJob).not.toHaveBeenCalled();

      // The failed poll still backed the set off, so a persistent failure cannot hot-loop. Once that lapses the
      // next poll succeeds: the submitter was not shut down by the earlier failure.
      await (submitter as any).pollPortal(portalConfig());
      expect(addJob).not.toHaveBeenCalled();
      advanceClockPastBackoff();
      await (submitter as any).pollPortal(portalConfig());
      expect(addJob).toHaveBeenCalledTimes(1);
    });
  });
});
