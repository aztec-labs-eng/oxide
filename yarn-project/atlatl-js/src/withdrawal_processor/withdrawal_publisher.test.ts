import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { TimeoutError } from '@aztec/foundation/error';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { OperationExecutorAbi } from '@oxide/l1-contracts';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { type Hex, decodeFunctionData, maxUint256 } from 'viem';

import { RelayerL1TxUtils } from '../relayer_l1_tx_utils.js';
import { EXECUTOR_MIN_PAYOUT_CALLDATA_GAS } from '../types.js';
import { CandidateWithdrawalJob, DiscoveryCursor, PortalContext } from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';
import { WithdrawalPublisher, WithdrawalPublisherOptions } from './withdrawal_publisher.js';

const MAX_RETRIES = 3;
const GAS_LIMIT_BUFFER_PERCENTAGE = 25;
const MIN_PAYOUT_0_GAS_ESTIMATE = 100_000n;
const SENT_GAS_LIMIT = 125_000n + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS;
const QUOTED_PAYOUT = 500n;
const MAX_FEE_PER_GAS = 10n;

const cursor = (blockNumber: number, checkpointNumber = blockNumber): DiscoveryCursor => ({
  checkpointNumber: CheckpointNumber(checkpointNumber),
  blockNumber: BlockNumber(blockNumber),
  blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
});

describe('WithdrawalPublisher', () => {
  let store: InMemoryWithdrawalJobStore;
  let context: PortalContext;
  let operationExecutor: EthAddress;
  let simulateContract: jest.Mock<(...args: any[]) => Promise<{ result: bigint }>>;
  let estimateGas: jest.Mock<(...args: any[]) => Promise<bigint>>;
  let getGasPrice: jest.Mock<() => Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>>;
  let sendWithGasPrice: jest.Mock<(...args: any[]) => Promise<unknown>>;
  let weiToUSD: jest.Mock<(wei: bigint) => Promise<bigint>>;
  let hasMessageBeenConsumedAtEpoch: jest.Mock<() => Promise<boolean>>;
  let onError: jest.Mock<(error: unknown) => void>;
  let publisher: WithdrawalPublisher;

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
      executor: EthAddress.random(),
      userPayloadHash: Fr.random(),
      recipient: EthAddress.random(),
      relayerTip: 300_000n,
      fpcBeneficiary: EthAddress.ZERO,
      fpcCut: 0n,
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

  const seedCandidate = async (leafId: bigint): Promise<CandidateWithdrawalJob> => {
    await store.addJobs(cursor(10), [
      {
        portal: context,
        tx: detachedCandidate(leafId).tx,
        message: {
          content: Fr.random(),
          executor: EthAddress.random(),
          userPayloadHash: Fr.random(),
          recipient: EthAddress.random(),
          relayerTip: 300_000n,
          fpcBeneficiary: EthAddress.ZERO,
          fpcCut: 0n,
          proverTip: 10n,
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
      portalCalldata: '0xabcd',
      message: {
        ...discovered.message,
        leafId,
        membershipWitness: { leafIndex: 0n, siblingPath: { pathSize: 10 } } as any,
      },
    } as CandidateWithdrawalJob;
    await store.updateJobs([job]);
    return job;
  };

  const publish = (job: CandidateWithdrawalJob, target: WithdrawalPublisher = publisher) =>
    (target as any).publishJob(job);

  const makePublisher = (overrides: Partial<WithdrawalPublisherOptions> = {}) => {
    const signer = jest.fn(() => Promise.resolve({ r: '0x0' as Hex, s: '0x0' as Hex, v: 27n })) as any;
    const l1TxUtils = new RelayerL1TxUtils({
      client: {
        simulateContract: (...args: any[]) => (simulateContract as any)(...args),
        estimateGas: (...args: any[]) => (estimateGas as any)(...args),
      } as any,
      address: EthAddress.random(),
      signer,
      config: { gasLimitBufferPercentage: GAS_LIMIT_BUFFER_PERCENTAGE },
    });
    jest.spyOn(l1TxUtils, 'getGasPrice').mockImplementation((() => getGasPrice()) as any);
    jest
      .spyOn(l1TxUtils, 'sendTransactionWithGasPrice')
      .mockImplementation(((...args: any[]) => sendWithGasPrice(...args)) as any);

    return new WithdrawalPublisher({
      store,
      outbox: {
        hasMessageBeenConsumedAtEpoch: (...args: any[]) => (hasMessageBeenConsumedAtEpoch as any)(...args),
      } as any,
      operationExecutor,
      priceOracle: { weiToUSD: (...args: any[]) => (weiToUSD as any)(...args) } as any,
      l1TxUtils,
      maxRetries: MAX_RETRIES,
      allowUnprofitable: false,
      getWithdrawalPolicy: () => ({
        minWithdrawalTip: 0n,
        minWithdrawalProfit: 0n,
        minWithdrawalProfitMarginBps: 0n,
      }),
      onError,
      ...overrides,
    });
  };

  const decodeExecute = (data: Hex) => {
    const { functionName, args } = decodeFunctionData({ abi: OperationExecutorAbi, data });
    expect(functionName).toBe('execute');
    return {
      target: args![0] as Hex,
      data: args![1] as Hex,
      payoutToken: args![2] as Hex,
      minPayout: args![3] as bigint,
    };
  };

  beforeEach(async () => {
    store = new InMemoryWithdrawalJobStore();
    context = {
      l1Portal: EthAddress.random(),
      l2Portal: await AztecAddress.random(),
      token: EthAddress.random(),
    };
    operationExecutor = EthAddress.random();
    simulateContract = jest.fn(() => Promise.resolve({ result: QUOTED_PAYOUT }));
    estimateGas = jest.fn(() => Promise.resolve(MIN_PAYOUT_0_GAS_ESTIMATE));
    getGasPrice = jest.fn(() => Promise.resolve({ maxFeePerGas: MAX_FEE_PER_GAS, maxPriorityFeePerGas: 5n }));
    sendWithGasPrice = jest.fn(() => Promise.resolve({ txHash: '0x1', state: {}, settled: Promise.resolve({}) }));
    weiToUSD = jest.fn(() => Promise.resolve(0n));
    hasMessageBeenConsumedAtEpoch = jest.fn(() => Promise.resolve(false));
    onError = jest.fn();

    publisher = makePublisher();
  });

  it('submits execute(portal, portalCalldata, portalToken, minPayout) to the executor', async () => {
    weiToUSD.mockResolvedValue(123n);
    const job = await seedCandidate(1n);

    await publish(job);

    expect(sendWithGasPrice).toHaveBeenCalledTimes(1);
    const [request] = sendWithGasPrice.mock.calls[0] as [{ to: string; data: Hex }];
    expect(request.to.toLowerCase()).toBe(operationExecutor.toString());
    const decoded = decodeExecute(request.data);
    expect(decoded.target.toLowerCase()).toBe(context.l1Portal.toString());
    expect(decoded.payoutToken.toLowerCase()).toBe(context.token.toString());
    expect(decoded.minPayout).toBe(123n);
    expect(decoded.data).toBe('0xabcd');
  });

  it('quotes the payout through the executor with minPayout 0 before sending', async () => {
    weiToUSD.mockResolvedValue(123n);
    const job = await seedCandidate(1n);

    await publish(job);

    expect(simulateContract).toHaveBeenCalledTimes(1);
    const [call] = simulateContract.mock.calls[0] as [any];
    expect(call.address.toLowerCase()).toBe(operationExecutor.toString());
    expect(call.functionName).toBe('execute');
    expect(call.args[3]).toBe(0n);
  });

  it('quotes and estimates at the max fee the tx carries, with the sender balance overridden', async () => {
    const job = await seedCandidate(1n);

    await publish(job);

    const [quoteCall] = simulateContract.mock.calls[0] as [any];
    expect(quoteCall.gasPrice).toBe(MAX_FEE_PER_GAS);
    expect(quoteCall.stateOverride).toEqual([{ address: quoteCall.account, balance: maxUint256 }]);
    const [estimateCall] = estimateGas.mock.calls[0] as [any];
    expect(estimateCall.gasPrice).toBe(MAX_FEE_PER_GAS);
    expect(estimateCall.stateOverride).toEqual([{ address: estimateCall.account, balance: maxUint256 }]);
  });

  it('pins the buffered minPayout-0 gas estimate plus the minPayout calldata gas on the send', async () => {
    const job = await seedCandidate(1n);

    await publish(job);

    const [estimateRequest] = estimateGas.mock.calls[0] as [{ to: string; data: Hex }];
    expect(estimateRequest.to.toLowerCase()).toBe(operationExecutor.toString());
    expect(decodeExecute(estimateRequest.data).minPayout).toBe(0n);
    const [, gasConfig] = sendWithGasPrice.mock.calls[0] as [unknown, { gasLimit: bigint }];
    expect(gasConfig.gasLimit).toBe(SENT_GAS_LIMIT);
  });

  it('sends with minPayout 0 when the publisher allows unprofitable jobs', async () => {
    const permissivePublisher = makePublisher({ allowUnprofitable: true });
    const job = await seedCandidate(1n);

    await publish(job, permissivePublisher);

    expect(weiToUSD).not.toHaveBeenCalled();
    const [request] = sendWithGasPrice.mock.calls[0] as [{ to: string; data: Hex }];
    expect(decodeExecute(request.data).minPayout).toBe(0n);
  });

  it('prices minPayout at the maxFeePerGas the tx is sent with', async () => {
    weiToUSD.mockResolvedValue(1n);
    const network = { maxFeePerGas: 42n, maxPriorityFeePerGas: 5n };
    getGasPrice.mockResolvedValue(network);
    const job = await seedCandidate(1n);

    await publish(job);

    expect(weiToUSD).toHaveBeenCalledWith(SENT_GAS_LIMIT * 42n);
    expect(sendWithGasPrice).toHaveBeenCalledWith(expect.anything(), { gasLimit: SENT_GAS_LIMIT }, network);
  });

  it('pins the fixed profit floor after adding the buffered gas cost', async () => {
    weiToUSD.mockImplementation(wei => Promise.resolve(wei));
    simulateContract.mockResolvedValue({ result: 2_000_000n });
    const policyPublisher = makePublisher({
      getWithdrawalPolicy: () => ({
        minWithdrawalTip: 0n,
        minWithdrawalProfit: 100n,
        minWithdrawalProfitMarginBps: 0n,
      }),
    });
    const job = await seedCandidate(1n);

    await publish(job, policyPublisher);

    const [request] = sendWithGasPrice.mock.calls[0] as [{ data: Hex }];
    expect(decodeExecute(request.data).minPayout).toBe(SENT_GAS_LIMIT * MAX_FEE_PER_GAS + 100n);
  });

  it('pins the configured minimum tip against the executor payout', async () => {
    weiToUSD.mockImplementation(wei => Promise.resolve(wei));
    simulateContract.mockResolvedValue({ result: 2_000_000n });
    const policyPublisher = makePublisher({
      getWithdrawalPolicy: () => ({
        minWithdrawalTip: 1_500_000n,
        minWithdrawalProfit: 0n,
        minWithdrawalProfitMarginBps: 0n,
      }),
    });
    const job = await seedCandidate(1n);

    await publish(job, policyPublisher);

    const [request] = sendWithGasPrice.mock.calls[0] as [{ data: Hex }];
    expect(decodeExecute(request.data).minPayout).toBe(1_500_000n);
  });

  it('pins the margin floor after adding the buffered gas cost', async () => {
    weiToUSD.mockImplementation(wei => Promise.resolve(wei));
    simulateContract.mockResolvedValue({ result: 2_000_000n });
    const policyPublisher = makePublisher({
      getWithdrawalPolicy: () => ({
        minWithdrawalTip: 0n,
        minWithdrawalProfit: 0n,
        minWithdrawalProfitMarginBps: 2_500n,
      }),
    });
    const job = await seedCandidate(1n);

    await publish(job, policyPublisher);

    const [request] = sendWithGasPrice.mock.calls[0] as [{ data: Hex }];
    expect(decodeExecute(request.data).minPayout).toBe(1_671_787n);
  });

  const expiredSend = () => {
    const settled = Promise.reject(new TimeoutError('L1 transaction 0xdeadbeef timed out'));
    settled.catch(() => undefined);
    return Promise.resolve({ txHash: '0x1', state: {}, settled });
  };

  it('returns the job to proven without burning a retry when the tx expires before it is included', async () => {
    sendWithGasPrice.mockImplementationOnce(expiredSend);
    const job = await seedCandidate(1n);

    await publish(job);

    // An expired tx is a price event, not a submission failure: through the relay it is dropped rather than landed at a loss.
    expect(onError).not.toHaveBeenCalled();
    const [deferred] = await store.getJobs();
    expect(deferred.status).toBe('proven');
    expect(deferred.retries).toBe(0);
  });

  it('deletes the jobs of an expired job whose messages were consumed after the timeout', async () => {
    sendWithGasPrice.mockImplementationOnce(expiredSend);
    hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);
    const job = await seedCandidate(1n);

    await publish(job);

    expect(await store.getJobs()).toHaveLength(0);
  });

  it('returns the job to proven without burning a retry when the quoted payout misses minPayout', async () => {
    simulateContract.mockResolvedValue({ result: 100n });
    weiToUSD.mockResolvedValue(200n);
    const job = await seedCandidate(1n);

    await publish(job);

    expect(sendWithGasPrice).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    const [deferred] = await store.getJobs();
    expect(deferred.status).toBe('proven');
    expect(deferred.retries).toBe(0);
  });

  it('skips a stale job before simulating or sending', async () => {
    await publish(detachedCandidate(1n));

    expect(simulateContract).not.toHaveBeenCalled();
    expect(sendWithGasPrice).not.toHaveBeenCalled();
  });

  it('simulates and sends a current, profitable job', async () => {
    const job = await seedCandidate(1n);
    hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);

    await publish(job);

    expect(simulateContract).toHaveBeenCalledTimes(1);
    expect(sendWithGasPrice).toHaveBeenCalledTimes(1);
    expect(await store.getJobs()).toHaveLength(0);
  });

  it('still burns retry budget on a simulation revert that is not a payout miss', async () => {
    const job = await seedCandidate(1n);
    simulateContract.mockRejectedValueOnce(new Error('OxidePortal__WithdrawalAlreadyClaimed()'));

    await publish(job);

    expect(sendWithGasPrice).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('retrying');
    expect(reconciled.retries).toBe(1);
  });

  it('tombstones a job that has exhausted its submission retry budget on a genuine send failure', async () => {
    const seeded = await seedCandidate(1n);
    const job = { ...seeded, retries: MAX_RETRIES } as CandidateWithdrawalJob;
    await store.updateJobs([job]);
    sendWithGasPrice.mockRejectedValueOnce(new Error('tx failed'));

    await publish(job);

    expect(onError).toHaveBeenCalledTimes(2);
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('failed');
    expect((reconciled as any).failureReason).toMatch(/submission retries/);
  });

  it('keeps a job retrying on the attempt that spends its last retry', async () => {
    const seeded = await seedCandidate(1n);
    const job = { ...seeded, retries: MAX_RETRIES - 1 } as CandidateWithdrawalJob;
    await store.updateJobs([job]);
    sendWithGasPrice.mockRejectedValueOnce(new Error('tx failed'));

    await publish(job);

    expect(onError).toHaveBeenCalledTimes(1);
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('retrying');
    expect(reconciled.retries).toBe(MAX_RETRIES);
  });

  it('recovers from a failed send: reports the error, marks jobs retrying, and still publishes the next job', async () => {
    const first = await seedCandidate(1n);
    sendWithGasPrice.mockRejectedValueOnce(new Error('tx failed'));

    await publish(first);

    expect(onError).toHaveBeenCalledTimes(1);
    const afterFailure = await store.getJobs();
    expect(afterFailure).toHaveLength(1);
    expect(afterFailure[0].status).toBe('retrying');

    const second = await seedCandidate(2n);
    hasMessageBeenConsumedAtEpoch.mockResolvedValue(true);
    await publish(second);

    expect(sendWithGasPrice).toHaveBeenCalledTimes(2);
  });

  it('a failing job does not wedge the serial publish queue', async () => {
    publisher.start();
    sendWithGasPrice.mockRejectedValueOnce(new Error('boom'));
    const a = await seedCandidate(1n);
    const b = await seedCandidate(2n);

    publisher.addJob(a);
    publisher.addJob(b);
    await (publisher as any).publishQueue.put(() => {});

    expect(sendWithGasPrice).toHaveBeenCalledTimes(2);
    await publisher.stop();
  });
});
