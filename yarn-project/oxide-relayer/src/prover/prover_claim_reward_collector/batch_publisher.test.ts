import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { sleep } from '@aztec-labs/foundation/sleep';

import { ProverClaim } from '@oxide/l1-contracts/oxide_portal.js';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { L1SubmissionBatchSender } from '../../l1_submission_batcher.js';
import { ProverPortalConfig } from '../prover_claim_lib/index.js';
import { type BatchPublishResult, BatchPublisher, BatchPublisherOptions } from './batch_publisher.js';

const POLL_MS = 5;

const claim: ProverClaim = {
  claimArgs: {
    content: { executor: EthAddress.random(), userPayloadHash: Fr.random(), amount: 1n, proverTip: 1n, randomness: 0n },
    checkpointNumber: CheckpointNumber(1),
    withdrawalId: '0x'.padEnd(66, '0') as any,
    teeSignature: '0x' as any,
  },
  epochNumber: 1n as any,
  messageLeafIndex: 0n,
  path: [],
  proofLength: 1n,
  checkpointNumber: CheckpointNumber(1),
};

const portal = {
  context: { l1Portal: EthAddress.random(), proverSubsidy: EthAddress.random() },
} as ProverPortalConfig;

type MinedReceipt = { blockNumber: bigint; transactionHash: `0x${string}`; status: 'success' | 'reverted' };

describe('BatchPublisher', () => {
  let head: bigint;
  let maxFeePerGasCap: bigint | undefined;
  let gasPrice: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  let getFeesPerGas: jest.Mock<() => Promise<typeof gasPrice>>;
  let getBlockNumber: jest.Mock<() => Promise<bigint>>;
  let getTransactionReceipt: jest.Mock<(arg: { hash: `0x${string}` }) => Promise<MinedReceipt>>;
  let sendTransactionWithGasPrice: jest.Mock<
    (...args: Parameters<L1SubmissionBatchSender['sendTransactionWithGasPrice']>) => Promise<{
      txHash: `0x${string}`;
      settled: Promise<MinedReceipt>;
    }>
  >;

  const minedReceipt: MinedReceipt = { blockNumber: 100n, transactionHash: '0xabc', status: 'success' };

  const build = (overrides: Partial<BatchPublisherOptions> = {}) => {
    const portal = {
      address: EthAddress.random(),
      getContract: () => ({ simulate: { claimProverTips: () => Promise.resolve() } }),
    } as any;
    const l1TxUtils = {
      getSenderAddress: () => EthAddress.random(),
      maxFeePerGasCap,
      getFeesPerGas: () => getFeesPerGas(),
      // The queued utils monitor their own sends, so `settled` is the mined receipt.
      sendTransactionWithGasPrice: (...a: any[]) => (sendTransactionWithGasPrice as any)(...a),
      client: {
        getBlockNumber: () => getBlockNumber(),
        getTransactionReceipt: (arg: any) => getTransactionReceipt(arg),
      },
    } as any;
    const publisher = new BatchPublisher({
      portal,
      l1TxUtils,
      confirmations: 3n,
      confirmationPollIntervalMs: POLL_MS,
      ...overrides,
    });
    publisher.start();
    return publisher;
  };

  // Resolves to 'resolved'/'rejected' once settled, or 'pending' if still unsettled after a short grace period.
  const settle = async (p: Promise<void>): Promise<'resolved' | 'rejected' | 'pending'> => {
    let state: 'resolved' | 'rejected' | 'pending' = 'pending';
    p.then(
      () => (state = 'resolved'),
      () => (state = 'rejected'),
    );
    await sleep(POLL_MS * 6);
    return state;
  };

  beforeEach(() => {
    head = 100n;
    maxFeePerGasCap = undefined;
    gasPrice = { maxFeePerGas: 70_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
    getFeesPerGas = jest.fn(() => Promise.resolve(gasPrice));
    getBlockNumber = jest.fn(() => Promise.resolve(head));
    getTransactionReceipt = jest.fn(() => Promise.resolve(minedReceipt));
    sendTransactionWithGasPrice = jest.fn(() =>
      Promise.resolve({ txHash: '0xabc' as const, settled: Promise.resolve(minedReceipt) }),
    );
  });

  const published = (result: BatchPublishResult) => {
    expect(result.status).toBe('published');
    if (result.status !== 'published') {
      throw new Error('Expected a published batch');
    }
    return result;
  };

  it('checks a fresh fee after the queue opens and defers if it rose above the cap', async () => {
    maxFeePerGasCap = 80_000_000_000n;
    let openQueue!: () => void;
    const gate = new Promise<void>(resolve => (openQueue = resolve));
    let markQueued!: () => void;
    const queued = new Promise<void>(resolve => (markQueued = resolve));
    const publisher = build({
      confirmations: 0n,
      l1SubmissionBatcher: {
        enqueue: async submission => {
          markQueued();
          await gate;
          return submission.submit({
            sendTransaction: jest.fn(() => {
              throw new Error('Unexpected unpriced send');
            }),
            sendTransactionWithGasPrice: sendTransactionWithGasPrice as any,
          });
        },
      },
    });

    const result = publisher.publish(portal, [claim]);
    await queued;
    expect(getFeesPerGas).not.toHaveBeenCalled();
    gasPrice = { ...gasPrice, maxFeePerGas: 90_000_000_000n };
    openQueue();

    await expect(result).resolves.toEqual({ status: 'deferred' });
    expect(sendTransactionWithGasPrice).not.toHaveBeenCalled();
    expect(getTransactionReceipt).not.toHaveBeenCalled();
    await publisher.stop();
  });

  it('sends the exact checked fee when it equals the cap', async () => {
    maxFeePerGasCap = gasPrice.maxFeePerGas;
    const publisher = build({ confirmations: 0n });

    published(await publisher.publish(portal, [claim]));

    expect(getFeesPerGas).toHaveBeenCalledTimes(1);
    expect(sendTransactionWithGasPrice).toHaveBeenCalledWith(
      expect.objectContaining({ to: expect.any(String), data: expect.any(String) }),
      undefined,
      gasPrice,
    );
    await publisher.stop();
  });

  it('publish resolves at mined; confirmed resolves only once the tx is confirmations blocks deep', async () => {
    const publisher = build();
    const { confirmed } = published(await publisher.publish(portal, [claim])); // resolves at mined

    expect(await settle(confirmed)).toBe('pending'); // head 100, mined at 100 => 1 block deep < 3

    head = 102n; // 100..102 => 3 blocks deep
    await expect(confirmed).resolves.toBeUndefined();
    expect(getTransactionReceipt).toHaveBeenCalled();
  });

  it('confirmed rejects when the tx was reorged out (receipt missing at depth)', async () => {
    getTransactionReceipt.mockRejectedValue(new Error('not found'));
    const publisher = build();
    head = 102n;

    const { confirmed } = published(await publisher.publish(portal, [claim]));
    await expect(confirmed).rejects.toThrow(/reorged out or reverted/);
  });

  it('confirmed rejects when the re-checked receipt is reverted', async () => {
    getTransactionReceipt.mockResolvedValue({ ...minedReceipt, status: 'reverted' });
    const publisher = build();
    head = 102n;

    const { confirmed } = published(await publisher.publish(portal, [claim]));
    await expect(confirmed).rejects.toThrow(/reorged out or reverted/);
  });

  it('confirmed keeps waiting when re-mined into a deeper block and resolves at the new depth', async () => {
    getTransactionReceipt.mockResolvedValue({ ...minedReceipt, blockNumber: 105n });
    const publisher = build();
    head = 102n; // first depth check passes (100..102) but fresh receipt is at 105
    const { confirmed } = published(await publisher.publish(portal, [claim]));

    expect(await settle(confirmed)).toBe('pending'); // now measuring from 105; head 102 < 105

    head = 107n; // 105..107 => 3 blocks deep
    await expect(confirmed).resolves.toBeUndefined();
  });

  it('confirmed resolves immediately at the mined receipt when confirmations is 0n', async () => {
    const publisher = build({ confirmations: 0n });

    const { confirmed } = published(await publisher.publish(portal, [claim]));
    await expect(confirmed).resolves.toBeUndefined();
    expect(getBlockNumber).not.toHaveBeenCalled();
    expect(getTransactionReceipt).not.toHaveBeenCalled();
  });

  it("keeps a later publish's confirmed independent of an earlier tx that fails to confirm", async () => {
    const publisher = build();
    head = 102n;

    // The first tx is reorged out; the second confirms normally.
    getTransactionReceipt.mockRejectedValueOnce(new Error('not found'));
    const first = published(await publisher.publish(portal, [claim]));
    await expect(first.confirmed).rejects.toThrow(/reorged out or reverted/);

    const second = published(await publisher.publish(portal, [claim]));
    // Confirmations are not chained: the collector retries the first batch, so a later batch must still settle.
    await expect(second.confirmed).resolves.toBeUndefined();
  });
});
