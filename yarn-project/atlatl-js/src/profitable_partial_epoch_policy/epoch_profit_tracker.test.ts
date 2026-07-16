import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Checkpoint } from '@aztec/stdlib/checkpoint';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { L1_TRANSACTION_GAS_CAP, portalId } from '../types.js';
import { EpochProfitTracker, EpochProfitTrackerOptions } from './epoch_profit_tracker.js';
import { DiscoveredClaim, PriceOracle, ProverPortalConfig } from './types.js';

describe('EpochProfitTracker', () => {
  const l1Portal = EthAddress.random();
  const token = EthAddress.random();
  let discover: jest.Mock<() => Promise<DiscoveredClaim[]>>;

  // A single claim with a fixed tip; only `rewardContext.tip` is priced. Its checkpoint sits above the (zero)
  // covered watermark so it survives filtering.
  const claim = (tip: bigint): DiscoveredClaim =>
    ({
      portalId: portalId(l1Portal),
      checkpointNumber: CheckpointNumber(1),
      rewardContext: { tip } as any,
      txRef: {} as any,
      withdrawalIndex: 0,
      leafId: 1n,
    }) as DiscoveredClaim;

  const checkpoints = (count: number): Checkpoint[] =>
    Array.from({ length: count }, (_, i) => ({ number: CheckpointNumber(i + 1) }) as unknown as Checkpoint);

  const portal = {
    context: { l1Portal, token, l2Portal: undefined, subsidyManager: EthAddress.random() },
    adaptor: {},
    subsidyModel: { quoteBatch: () => Promise.resolve({ subsidy: 0n }) },
  } as unknown as ProverPortalConfig;

  // Identity pricing: token amounts and gas units map 1:1 into the quote currency.
  const priceOracle = {
    getGasCost: (gas: bigint) => Promise.resolve(gas),
    getNativeTokenPrice: (v: bigint) => Promise.resolve(v),
    getTokenPrice: (_t: EthAddress, v: bigint) => Promise.resolve(v),
  } as unknown as PriceOracle;

  const makeTracker = (provingCostPerCheckpoint: bigint) =>
    new EpochProfitTracker({
      discoverer: { discover } as any,
      pool: {} as any,
      rollup: {} as any,
      portals: [portal],
      priceOracle,
      defaultClaimPolicy: {
        minClaimReward: 0n,
        minBatchReward: 0n,
        minClaimProfit: 0n,
        minClaimProfitMarginBps: 0n,
        minBatchProfit: 0n,
        minBatchProfitMarginBps: 0n,
      },
      // Zero out the rollup proof gas so the only gas cost is the claim batch (base + per-item = 200_000).
      rollupSubmitEpochProofGas: 0n,
      batchGasLimit: L1_TRANSACTION_GAS_CAP,
      minEpochProfit: 0n,
      minEpochProfitMarginBps: 0n,
      provingCostPerCheckpoint,
    } satisfies EpochProfitTrackerOptions);

  beforeEach(() => {
    // Reward 1_000_000 vs claim-batch gas 200_000 leaves 800_000 profit before any proving cost.
    discover = jest.fn(() => Promise.resolve([claim(1_000_000n)]));
  });

  it('submits a profitable prefix when proving cost is zero', async () => {
    const decision = await makeTracker(0n).evaluate(EpochNumber(1), checkpoints(1));
    expect(decision.submit).toBe(true);
    expect(decision.details?.provingCostValue).toBe(0n);
    expect(decision.details?.profit).toBe(800_000n);
  });

  it('rejects the same prefix once the proving cost outweighs the profit', async () => {
    const decision = await makeTracker(1_000_000n).evaluate(EpochNumber(1), checkpoints(1));
    expect(decision.submit).toBe(false);
    expect(decision.details?.provingCostValue).toBe(1_000_000n);
    expect(decision.details?.profit).toBe(-200_000n);
  });

  it('scales the proving cost with prefix length, rejecting a longer prefix with no extra claims', async () => {
    // 300_000 per checkpoint: a 2-checkpoint prefix still clears (800k − 600k), a 3-checkpoint one does not.
    const short = await makeTracker(300_000n).evaluate(EpochNumber(1), checkpoints(2));
    expect(short.submit).toBe(true);
    expect(short.details?.provingCostValue).toBe(600_000n);

    const long = await makeTracker(300_000n).evaluate(EpochNumber(2), checkpoints(3));
    expect(long.submit).toBe(false);
    expect(long.details?.provingCostValue).toBe(900_000n);
  });
});
