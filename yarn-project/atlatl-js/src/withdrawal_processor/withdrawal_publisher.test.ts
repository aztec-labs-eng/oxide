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
import { CandidateWithdrawalJob, DiscoveryCursor, WithdrawalPortalContext } from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';
import { WithdrawalPublisher, WithdrawalPublisherOptions } from './withdrawal_publisher.js';

const MAX_RETRIES = 3;
const GAS_LIMIT_BUFFER_PERCENTAGE = 25;
/** What `eth_estimateGas` returns for the `minPayout = 0` execute the publisher quotes with. */
const MIN_PAYOUT_0_GAS_ESTIMATE = 100_000n;
/** The gas limit sent: the buffered estimate plus the gas the real minPayout adds to calldata. */
const SENT_GAS_LIMIT = 125_000n + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS;
// The quote must cover the fixed relayer tip in every fixture.
const QUOTED_PAYOUT = 300_000n;
const MAX_FEE_PER_GAS = 10n;

const cursor = (blockNumber: number, checkpointNumber = blockNumber): DiscoveryCursor => ({
  checkpointNumber: CheckpointNumber(checkpointNumber),
  blockNumber: BlockNumber(blockNumber),
  blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
});

describe('WithdrawalPublisher', () => {
  let store: InMemoryWithdrawalJobStore;
  let context: WithdrawalPortalContext;
  let operationExecutor: EthAddress;
  let simulateContract: jest.Mock<(...args: any[]) => Promise<{ result: bigint }>>;
  let estimateGas: jest.Mock<(...args: any[]) => Promise<bigint>>;
  let getGasPrice: jest.Mock<() => Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>>;
  let sendWithGasPrice: jest.Mock<(...args: any[]) => Promise<unknown>>;
  let weiToUSD: jest.Mock<(wei: bigint) => Promise<bigint>>;
  let hasMessageBeenConsumedAtEpoch: jest.Mock<() => Promise<boolean>>;
  let onError: jest.Mock<(error: unknown) => void>;
  let publisher: WithdrawalPublisher;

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
      executor: EthAddress.random(),
      userPayloadHash: Fr.random(),
      relayerTip: 300_000n,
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

  // A candidate job that actually lives in the store, so isJobStale sees it as current.
  const seedCandidate = async (leafId: bigint): Promise<CandidateWithdrawalJob> => {
    await store.addJobs(cursor(10), [
      {
        portal: context,
        tx: detachedCandidate(leafId).tx,
        message: {
          content: Fr.random(),
          executor: EthAddress.random(),
          userPayloadHash: Fr.random(),
          relayerTip: 300_000n,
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
      portals: [{ context, adaptor: {} as any }],
      defaultWithdrawalPolicy: {
        minWithdrawalTip: 0n,
        minWithdrawalProfit: 0n,
        minWithdrawalProfitMarginBps: 0n,
      },
      outbox: {
        hasMessageBeenConsumedAtEpoch: (...args: any[]) => (hasMessageBeenConsumedAtEpoch as any)(...args),
      } as any,
      operationExecutor,
      priceOracle: { weiToUSD: (...args: any[]) => (weiToUSD as any)(...args) } as any,
      l1TxUtils,
      maxRetries: MAX_RETRIES,
      allowUnprofitable: false,
      onError,
      ...overrides,
    });
  };

  // Decode the `execute(target, data, payoutToken, minPayout)` calldata of a captured send request.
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
    expect(decoded.minPayout).toBe(job.message.relayerTip);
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

  // Quote and estimate with the transaction fee cap. The final minimum payout protects later subsidy changes.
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

    // The estimate targets the executor with a `minPayout = 0` execute, so it covers the wrapper's overhead.
    const [estimateRequest] = estimateGas.mock.calls[0] as [{ to: string; data: Hex }];
    expect(estimateRequest.to.toLowerCase()).toBe(operationExecutor.toString());
    expect(decodeExecute(estimateRequest.data).minPayout).toBe(0n);
    const [, gasConfig] = sendWithGasPrice.mock.calls[0] as [unknown, { gasLimit: bigint }];
    expect(gasConfig.gasLimit).toBe(SENT_GAS_LIMIT);
  });

  it('sends with the committed relayer tip when the publisher allows unprofitable jobs', async () => {
    const permissivePublisher = makePublisher({ allowUnprofitable: true });
    const job = await seedCandidate(1n);

    await publish(job, permissivePublisher);

    expect(weiToUSD).not.toHaveBeenCalled();
    const [request] = sendWithGasPrice.mock.calls[0] as [{ to: string; data: Hex }];
    expect(decodeExecute(request.data).minPayout).toBe(job.message.relayerTip);
  });

  it('pins the current gas cost and profit floor in the executor call', async () => {
    simulateContract.mockResolvedValue({ result: 500_000n });
    weiToUSD.mockResolvedValue(400_000n);
    const protectedPublisher = makePublisher({
      defaultWithdrawalPolicy: {
        minWithdrawalTip: 0n,
        minWithdrawalProfit: 50_000n,
        minWithdrawalProfitMarginBps: 0n,
      },
    });
    const job = await seedCandidate(1n);

    await publish(job, protectedPublisher);

    const [request] = sendWithGasPrice.mock.calls[0] as [{ data: Hex }];
    expect(decodeExecute(request.data).minPayout).toBe(450_000n);
  });

  it('sends the committed relayer tip with the network gas price', async () => {
    const network = { maxFeePerGas: 42n, maxPriorityFeePerGas: 5n };
    getGasPrice.mockResolvedValue(network);
    const job = await seedCandidate(1n);

    await publish(job);

    expect(sendWithGasPrice).toHaveBeenCalledWith(expect.anything(), { gasLimit: SENT_GAS_LIMIT }, network);
    const [request] = sendWithGasPrice.mock.calls[0] as [{ data: Hex }];
    expect(decodeExecute(request.data).minPayout).toBe(job.message.relayerTip);
  });

  // An expiry surfaces through `settled`, not the send call: the broadcast succeeds and the tx times out later.
  const expiredSend = () => {
    const settled = Promise.reject(new TimeoutError('L1 transaction 0xdeadbeef timed out'));
    settled.catch(() => undefined); // pre-handled branch, like the real RelayerL1TxUtils provides
    return Promise.resolve({ txHash: '0x1', state: {}, settled });
  };

  it('returns the job to proven without burning a retry when the tx expires before it is included', async () => {
    sendWithGasPrice.mockImplementationOnce(expiredSend);
    const job = await seedCandidate(1n);

    await publish(job);

    // An expired tx is dropped by the relay rather than landing at a loss, so it costs nothing and is not a failure.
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

    // The tx can land between the timeout and reconciliation, so the consumed check still wins over the deferral.
    expect(await store.getJobs()).toHaveLength(0);
  });

  it('returns the job to proven without burning a retry when the quoted payout misses minPayout', async () => {
    simulateContract.mockResolvedValue({ result: 100n });
    weiToUSD.mockResolvedValue(200n);
    const job = await seedCandidate(1n);

    await publish(job);

    expect(sendWithGasPrice).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    // A payout below break-even is a price event: the job goes back to proven with its retry budget intact. The
    // job submitter sees an unchanged proven set and backs the Portal off, so it is not re-quoted every poll.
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
    hasMessageBeenConsumedAtEpoch.mockResolvedValue(true); // the send consumed the message

    await publish(job);

    expect(simulateContract).toHaveBeenCalledTimes(1);
    expect(sendWithGasPrice).toHaveBeenCalledTimes(1);
    // Reconciliation deletes the consumed job.
    expect(await store.getJobs()).toHaveLength(0);
  });

  it('still burns retry budget on a simulation revert that is not a payout miss', async () => {
    const job = await seedCandidate(1n);
    simulateContract.mockRejectedValueOnce(new Error('OxidePortal__UserPayloadHashMismatch()'));

    await publish(job);

    expect(sendWithGasPrice).not.toHaveBeenCalled();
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
    sendWithGasPrice.mockRejectedValueOnce(new Error('tx failed'));

    await publish(job);

    // Reported twice: once for the send failure, once for the resulting tombstone.
    expect(onError).toHaveBeenCalledTimes(2);
    const [reconciled] = await store.getJobs();
    expect(reconciled.status).toBe('failed');
    expect((reconciled as any).failureReason).toMatch(/submission retries/);
  });

  it('keeps a job retrying on the attempt that spends its last retry', async () => {
    const seeded = await seedCandidate(1n);
    // One attempt below the cap: this failure takes `retries` to exactly `maxRetries`, which is still within budget.
    const job = { ...seeded, retries: MAX_RETRIES - 1 } as CandidateWithdrawalJob;
    await store.updateJobs([job]);
    sendWithGasPrice.mockRejectedValueOnce(new Error('tx failed'));

    await publish(job);

    // Only the send failure is reported: the job is not tombstoned yet.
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

    // A later job still publishes: the failure did not wedge the publisher.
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
    // Drain by enqueuing a trailing no-op behind both jobs.
    await (publisher as any).publishQueue.put(() => {});

    expect(sendWithGasPrice).toHaveBeenCalledTimes(2);
    await publisher.stop();
  });
});
