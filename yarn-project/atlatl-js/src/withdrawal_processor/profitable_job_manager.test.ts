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

describe('ProfitableJobManager', () => {
  let store: InMemoryWithdrawalJobStore;
  let context: PortalContext;
  let gasMultiplier: bigint;
  let maxGasPriceWei: bigint | undefined;
  let estimateGas: jest.Mock<() => Promise<bigint>>;
  let quoteBatch: jest.Mock<any>;
  let getGasCost: jest.Mock<(gas: bigint) => Promise<bigint>>;
  let getNativeTokenPrice: jest.Mock<(value: bigint) => Promise<bigint>>;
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
    subsidyModel: {
      quoteBatch: (...args: any[]) => quoteBatch(...args),
      getMaxGasPriceWei: () => Promise.resolve(maxGasPriceWei),
    },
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
        getNativeTokenPrice,
        getTokenPrice: (_t: EthAddress, v: bigint) => Promise.resolve(v),
      } as any,
      transactionPolicy: { allowSkip: true, maxBatchGas: L1_TRANSACTION_GAS_CAP },
      defaultBatchingPolicy: defaultPolicy,
      intervalMs: 1_000_000,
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
    maxGasPriceWei = undefined;
    estimateGas = jest.fn(() => Promise.resolve(200_000n));
    quoteBatch = jest.fn(() => Promise.resolve({ subsidy: 0n }));
    getGasCost = jest.fn((gas: bigint) => Promise.resolve(gas * gasMultiplier));
    getNativeTokenPrice = jest.fn((value: bigint) => Promise.resolve(value));
    hasMessageBeenConsumedAtEpoch = jest.fn(() => Promise.resolve(false));
    onProfitableBatch = jest.fn();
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
