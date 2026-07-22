import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { sleep } from '@aztec/foundation/sleep';

import { ProverClaim, RewardFloors } from '@oxide/l1-contracts/pool.js';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ProverPortalConfig } from '../prover_claim_lib/index.js';
import { BatchPublisher, BatchPublisherOptions } from './batch_publisher.js';

const POLL_MS = 5;

// Structurally valid claim: goes through toProverClaimArgs + encodeFunctionData with the real PoolAbi.
const claim: ProverClaim = {
  claimData: '0x',
  path: [],
  proofLength: 1n,
  checkpointNumber: CheckpointNumber(1),
  subsidyContext: {
    operationSelector: '0x12345678',
    epochNumber: 1n as any,
    messageLeafIndex: 0n,
    pathLength: 0n,
    tip: 1n,
    policyData: '0x',
  },
};

const floors: RewardFloors = { perOp: 0n, batch: 0n };

const portal = {
  context: { l1Portal: EthAddress.random(), subsidyManager: EthAddress.random() },
} as ProverPortalConfig;

type MinedReceipt = { blockNumber: bigint; transactionHash: `0x${string}`; status: 'success' | 'reverted' };

describe('BatchPublisher', () => {
  let head: bigint;
  let getBlockNumber: jest.Mock<() => Promise<bigint>>;
  let getTransactionReceipt: jest.Mock<(arg: { hash: `0x${string}` }) => Promise<MinedReceipt>>;
  let sendAndMonitorTransaction: jest.Mock<() => Promise<{ receipt: MinedReceipt }>>;

  const minedReceipt: MinedReceipt = { blockNumber: 100n, transactionHash: '0xabc', status: 'success' };

  const build = (overrides: Partial<BatchPublisherOptions> = {}) => {
    const pool = {
      address: EthAddress.random(),
      getContract: () => ({ simulate: { processProverClaims: () => Promise.resolve() } }),
    } as any;
    const l1TxUtils = {
      getSenderAddress: () => EthAddress.random(),
      sendAndMonitorTransaction: (...a: any[]) => (sendAndMonitorTransaction as any)(...a),
      client: {
        getBlockNumber: () => getBlockNumber(),
        getTransactionReceipt: (arg: any) => getTransactionReceipt(arg),
      },
    } as any;
    const publisher = new BatchPublisher({
      pool,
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
    getBlockNumber = jest.fn(() => Promise.resolve(head));
    getTransactionReceipt = jest.fn(() => Promise.resolve(minedReceipt));
    sendAndMonitorTransaction = jest.fn(() => Promise.resolve({ receipt: minedReceipt }));
  });

  it('publish resolves at mined; confirmed resolves only once the tx is confirmations blocks deep', async () => {
    const publisher = build();
    const { confirmed } = await publisher.publish(portal, [claim], floors); // resolves at mined

    expect(await settle(confirmed)).toBe('pending'); // head 100, mined at 100 => 1 block deep < 3

    head = 102n; // 100..102 => 3 blocks deep
    await expect(confirmed).resolves.toBeUndefined();
    expect(getTransactionReceipt).toHaveBeenCalled();
  });

  it('confirmed rejects when the tx was reorged out (receipt missing at depth)', async () => {
    getTransactionReceipt.mockRejectedValue(new Error('not found'));
    const publisher = build();
    head = 102n;

    const { confirmed } = await publisher.publish(portal, [claim], floors);
    await expect(confirmed).rejects.toThrow(/reorged out or reverted/);
  });

  it('confirmed rejects when the re-checked receipt is reverted', async () => {
    getTransactionReceipt.mockResolvedValue({ ...minedReceipt, status: 'reverted' });
    const publisher = build();
    head = 102n;

    const { confirmed } = await publisher.publish(portal, [claim], floors);
    await expect(confirmed).rejects.toThrow(/reorged out or reverted/);
  });

  it('confirmed keeps waiting when re-mined into a deeper block and resolves at the new depth', async () => {
    getTransactionReceipt.mockResolvedValue({ ...minedReceipt, blockNumber: 105n });
    const publisher = build();
    head = 102n; // first depth check passes (100..102) but fresh receipt is at 105
    const { confirmed } = await publisher.publish(portal, [claim], floors);

    expect(await settle(confirmed)).toBe('pending'); // now measuring from 105; head 102 < 105

    head = 107n; // 105..107 => 3 blocks deep
    await expect(confirmed).resolves.toBeUndefined();
  });

  it('confirmed resolves immediately at the mined receipt when confirmations is 0n', async () => {
    const publisher = build({ confirmations: 0n });

    const { confirmed } = await publisher.publish(portal, [claim], floors);
    await expect(confirmed).resolves.toBeUndefined();
    expect(getBlockNumber).not.toHaveBeenCalled();
    expect(getTransactionReceipt).not.toHaveBeenCalled();
  });

  it("poisons a later publish's confirmed when an earlier tx fails to confirm", async () => {
    getTransactionReceipt.mockRejectedValue(new Error('not found'));
    const publisher = build();
    head = 102n;

    const first = await publisher.publish(portal, [claim], floors);
    const second = await publisher.publish(portal, [claim], floors);

    await expect(first.confirmed).rejects.toThrow(/reorged out or reverted/);
    // The chain is fail-stop: the second's confirmation never runs, it inherits the earlier rejection.
    await expect(second.confirmed).rejects.toThrow(/reorged out or reverted/);
  });
});
