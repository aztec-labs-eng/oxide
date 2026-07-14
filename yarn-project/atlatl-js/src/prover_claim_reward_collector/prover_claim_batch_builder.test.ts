import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { TxHash } from '@aztec/stdlib/tx';

import { ProverClaim, RewardContext } from '@oxide/l1-contracts/pool.js';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ClaimPolicy, DiscoveredClaim } from '../prover_claim_lib/index.js';
import { PortalContext, portalId } from '../types.js';
import { CapturedRange } from './first_prover_tracker.js';
import { ProverClaimBatchBuilder } from './prover_claim_batch_builder.js';

// Identity price oracle: token/native prices pass through, so profit is exactly tip - gas.
const priceOracle = {
  getGasCost: (g: bigint) => Promise.resolve(g),
  getBaseFee: () => Promise.resolve(0n),
  getNativeTokenPrice: (c: bigint) => Promise.resolve(c),
  getTokenPrice: (_t: EthAddress, amt: bigint) => Promise.resolve(amt),
} as any;

const zeroPolicy: ClaimPolicy = {
  minClaimReward: 0n,
  minBatchReward: 0n,
  minClaimProfit: 0n,
  minClaimProfitMarginBps: 0n,
  minBatchProfit: 0n,
  minBatchProfitMarginBps: 0n,
};

describe('ProverClaimBatchBuilder', () => {
  let context: PortalContext;
  let publish: jest.Mock<(...args: any[]) => Promise<void>>;
  let setLastProcessedCheckpoint: jest.Mock<(...args: any[]) => Promise<void>>;
  let claimed: jest.Mock<(...args: any[]) => Promise<boolean>>;

  const range: CapturedRange = {
    epoch: EpochNumber(1),
    rangeStartCheckpoint: CheckpointNumber(1),
    epochCheckpoints: [{ number: CheckpointNumber(1) }, { number: CheckpointNumber(2) }] as any,
  };
  const lastCheckpoint = CheckpointNumber(2);

  // Tip identifies a claim end to end: it drives selection (rewardContext.tip) and is echoed into the
  // published proverClaim.subsidyContext, so a published claim maps back to its tip.
  const makeClaim = (tip: bigint, block: number): DiscoveredClaim => {
    const rewardContext: RewardContext = {
      operationSelector: '0x12345678',
      epochNumber: EpochNumber(1),
      checkpointNumber: CheckpointNumber(1),
      messageLeafIndex: BigInt(block),
      pathLength: 0n,
      tip,
      policyData: '0x',
    };
    return {
      portalId: portalId(context.l1Portal),
      checkpointNumber: CheckpointNumber(1),
      rewardContext,
      txRef: {
        epochNumber: EpochNumber(1),
        checkpointNumber: CheckpointNumber(1),
        blockNumber: BlockNumber(block),
        txHash: TxHash.random(),
      },
      withdrawalIndex: 0,
      leafId: BigInt(block),
    };
  };

  const publishedTips = () => publish.mock.calls.map(call => (call[1] as ProverClaim[]).map(c => c.subsidyContext.tip));

  const build = (claims: DiscoveredClaim[], portalPolicy: Partial<ClaimPolicy>, gas: bigint) => {
    const byBlock = new Map(claims.map(c => [c.txRef.blockNumber as number, c.rewardContext]));
    const pool = {
      claimed,
      getContract: () => ({ estimateGas: { processProverClaims: () => Promise.resolve(gas) } }),
    } as any;
    const portal = {
      context,
      adaptor: {
        buildProverClaims: () => Promise.resolve([]),
        buildProverClaimData: (txRef: any, _wi: number, proofLength: bigint): Promise<ProverClaim> =>
          Promise.resolve({ claimData: '0x', path: [], proofLength, subsidyContext: byBlock.get(txRef.blockNumber)! }),
      },
      subsidyModel: { quoteBatch: () => Promise.resolve({ subsidy: 0n }) },
      policy: portalPolicy,
    } as any;
    return new ProverClaimBatchBuilder({
      pool,
      portals: [portal],
      priceOracle,
      binding: {} as any,
      discoverer: { discover: () => Promise.resolve(claims) } as any,
      publisher: { publish } as any,
      store: { setLastProcessedCheckpoint } as any,
      defaultClaimPolicy: zeroPolicy,
      batchGasLimit: 10_000_000n,
      senderAddress: EthAddress.random(),
    });
  };

  beforeEach(() => {
    context = { l1Portal: EthAddress.random(), token: EthAddress.random(), subsidyManager: EthAddress.random() } as any;
    publish = jest.fn(() => Promise.resolve());
    setLastProcessedCheckpoint = jest.fn(() => Promise.resolve());
    claimed = jest.fn(() => Promise.resolve(false));
  });

  it('publishes multiple batches when claims overflow the per-batch item cap', async () => {
    const claims = [makeClaim(3_000_000n, 1), makeClaim(2_000_000n, 2), makeClaim(1_000_000n, 3)];
    const builder = build(claims, { maxItemsPerBatch: 1 }, 50_000n);

    await builder.onRange(range);

    expect(publish).toHaveBeenCalledTimes(3);
    // One claim per batch, tip-descending.
    expect(publishedTips()).toEqual([[3_000_000n], [2_000_000n], [1_000_000n]]);

    expect(setLastProcessedCheckpoint).toHaveBeenCalledTimes(1);
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
    // Checkpoint persists only after every publish.
    const lastPublishOrder = Math.max(...publish.mock.invocationCallOrder);
    expect(setLastProcessedCheckpoint.mock.invocationCallOrder[0]).toBeGreaterThan(lastPublishOrder);
  });

  it('stops the loop when the remainder is unprofitable, still persisting the checkpoint', async () => {
    const claims = [makeClaim(10_000_000n, 1), makeClaim(100n, 2)];
    const builder = build(claims, { maxItemsPerBatch: 1 }, 50_000n);

    await builder.onRange(range);

    // Big claim published; the 100-tip remainder (profit 100 - 50_000 < 0) is dropped.
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publishedTips()).toEqual([[10_000_000n]]);
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });

  it('filters out claims already claimed on-chain', async () => {
    const claims = [makeClaim(3_000_000n, 1), makeClaim(2_000_000n, 2)];
    // leafId 1 is already claimed.
    claimed.mockImplementation((_portal: EthAddress, _epoch: EpochNumber, leafId: bigint) =>
      Promise.resolve(leafId === 1n),
    );
    const builder = build(claims, {}, 50_000n);

    await builder.onRange(range);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publishedTips()).toEqual([[2_000_000n]]);
    expect(setLastProcessedCheckpoint).toHaveBeenCalledWith(lastCheckpoint);
  });
});
