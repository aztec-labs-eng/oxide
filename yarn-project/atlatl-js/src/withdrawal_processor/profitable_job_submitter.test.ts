import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { maxUint256 } from 'viem';

import { ProfitableJobSubmitter } from './profitable_job_submitter.js';
import {
  CandidateWithdrawalJob,
  PortalConfig,
  ProvenWithdrawalJob,
  WithdrawalPolicy,
  WithdrawalPortalContext,
} from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';

describe('ProfitableJobSubmitter', () => {
  let store: InMemoryWithdrawalJobStore;
  let context: WithdrawalPortalContext;
  let simulateContract: jest.Mock<(...args: any[]) => Promise<{ result: bigint }>>;
  let estimateContractGas: jest.Mock<(...args: any[]) => Promise<bigint>>;
  let weiToUSD: jest.Mock<(wei: bigint) => Promise<bigint>>;
  let consumed: jest.Mock<(...args: any[]) => Promise<boolean>>;
  let addJob: jest.Mock<(job: CandidateWithdrawalJob) => void>;

  const defaultPolicy: WithdrawalPolicy = {
    minWithdrawalTip: 0n,
    minWithdrawalProfit: 0n,
    minWithdrawalProfitMarginBps: 0n,
  };

  const provenJob = (id: string, tip = 300_000n, leafId = 1n): ProvenWithdrawalJob => ({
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
      executor: EthAddress.random(),
      userPayloadHash: Fr.random(),
      relayerTip: tip,
      proverTip: 10n,
      withdrawalIndex: 0,
      messageHash: Fr.random(),
      messageIndexInTx: 0,
      leafId,
      membershipWitness: { leafIndex: 0n, siblingPath: { pathSize: 10 } } as any,
    },
    portalCalldata: '0xabcd',
    updatedAt: 0,
    retries: 0,
  });

  const portalConfig = (policy: Partial<WithdrawalPolicy> = {}): PortalConfig => ({
    context,
    adaptor: { decodeMessages: () => [], buildPortalCalldata: () => ({ status: 'error' }) },
    policy,
  });

  const seed = async (tip = 300_000n, leafId = 1n) => {
    const source = provenJob('_', tip, leafId);
    await store.addJobs(
      { checkpointNumber: CheckpointNumber(10), blockNumber: BlockNumber(10), blockHash: `0x${'0'.repeat(64)}` },
      [{ portal: context, tx: source.tx, message: source.message }],
    );
    const [discovered] = (await store.getJobs()).slice(-1);
    const job = {
      ...discovered,
      status: 'proven',
      portalCalldata: '0xabcd',
      message: { ...discovered.message, leafId, membershipWitness: source.message.membershipWitness },
    } as ProvenWithdrawalJob;
    await store.updateJobs([job]);
    return job;
  };

  const makeSubmitter = (options: { allowUnprofitable?: boolean; maxRetries?: number } = {}) =>
    new ProfitableJobSubmitter({
      portals: [],
      store,
      outbox: { hasMessageBeenConsumedAtEpoch: (...args: any[]) => consumed(...args) } as any,
      operationExecutor: EthAddress.random(),
      client: {
        simulateContract: (...args: any[]) => simulateContract(...args),
        estimateContractGas: (...args: any[]) => estimateContractGas(...args),
      } as any,
      senderAddress: EthAddress.random(),
      priceOracle: { weiToUSD } as any,
      getEffectiveGasPriceWei: () => Promise.resolve(10n),
      defaultWithdrawalPolicy: defaultPolicy,
      allowUnprofitable: options.allowUnprofitable ?? false,
      intervalMs: 1_000_000,
      deferralBackoffMs: 30_000,
      maxRetries: options.maxRetries ?? 3,
      publisher: { addJob },
    });

  beforeEach(async () => {
    store = new InMemoryWithdrawalJobStore();
    context = {
      l1Portal: EthAddress.random(),
      l2Portal: await AztecAddress.random(),
      token: EthAddress.random(),
    };
    simulateContract = jest.fn(() => Promise.resolve({ result: 300_000n }));
    estimateContractGas = jest.fn(() => Promise.resolve(20_000n));
    weiToUSD = jest.fn(wei => Promise.resolve(wei));
    consumed = jest.fn(() => Promise.resolve(false));
    addJob = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('prices each exit through OperationExecutor', async () => {
    const submitter = makeSubmitter();

    const result = await (submitter as any).findProfitableJobs(portalConfig(), [provenJob('one')]);

    expect(result.profitable.map((job: ProvenWithdrawalJob) => job.id)).toEqual(['one']);
    expect(weiToUSD).toHaveBeenCalledWith(200_000n);
    const [simulation] = simulateContract.mock.calls[0] as [any];
    expect(simulation.functionName).toBe('execute');
    expect(simulation.gasPrice).toBe(10n);
    expect(simulation.stateOverride).toEqual([{ address: simulation.account, balance: maxUint256 }]);
  });

  it('keeps profitable jobs and leaves unprofitable jobs proven', async () => {
    simulateContract.mockResolvedValueOnce({ result: 300_000n }).mockResolvedValueOnce({ result: 100_000n });
    const submitter = makeSubmitter();

    const result = await (submitter as any).findProfitableJobs(portalConfig(), [
      provenJob('profitable', 300_000n, 1n),
      provenJob('unprofitable', 100_000n, 2n),
    ]);

    expect(result.profitable.map((job: ProvenWithdrawalJob) => job.id)).toEqual(['profitable']);
  });

  it('uses the realized executor payout when a subsidy raises a zero-tip withdrawal', async () => {
    simulateContract.mockResolvedValueOnce({ result: 300_000n });
    const submitter = makeSubmitter();

    const result = await (submitter as any).findProfitableJobs(portalConfig(), [provenJob('subsidized', 0n)]);

    expect(result.profitable.map((job: ProvenWithdrawalJob) => job.id)).toEqual(['subsidized']);
    expect(simulateContract).toHaveBeenCalledTimes(1);
  });

  it('parks an exit below the minimum tip', async () => {
    const submitter = makeSubmitter({ allowUnprofitable: true });
    const healthy = await seed(300_000n, 1n);
    const underTipped = await seed(5n, 2n);

    await (submitter as any).evaluatePortal(portalConfig({ minWithdrawalTip: 100n }), [healthy, underTipped]);

    expect(addJob).toHaveBeenCalledTimes(1);
    expect(addJob.mock.calls[0][0].id).toBe(healthy.id);
    expect((await store.getJobs()).find(job => job.id === underTipped.id)?.status).toBe('unqualified');
  });

  it('moves a reverting exit through the retry path', async () => {
    simulateContract.mockRejectedValueOnce(new Error('Portal reverted'));
    const submitter = makeSubmitter({ allowUnprofitable: true });
    const job = await seed();

    await (submitter as any).evaluatePortal(portalConfig(), [job]);

    expect(addJob).not.toHaveBeenCalled();
    const [retried] = await store.getJobs();
    expect(retried.status).toBe('retrying');
    expect(retried.retries).toBe(1);
  });

  it('deletes an exit whose outbox message is consumed', async () => {
    consumed.mockResolvedValue(true);
    const submitter = makeSubmitter({ allowUnprofitable: true });
    const job = await seed();

    await (submitter as any).evaluatePortal(portalConfig(), [job]);

    expect(addJob).not.toHaveBeenCalled();
    expect(await store.getJobs()).toHaveLength(0);
  });

  it('restores proven state when the publisher rejects a job', async () => {
    addJob.mockImplementationOnce(() => {
      throw new Error('publisher rejected job');
    });
    const submitter = makeSubmitter({ allowUnprofitable: true });
    const job = await seed();

    await (submitter as any).evaluatePortal(portalConfig(), [job]);

    expect((await store.getJobs())[0].status).toBe('proven');
  });
});
