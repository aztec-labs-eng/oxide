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
  // Checkpoint -> L1 block the first-prover record landed in; absent means uncovered. Mutated per test to model
  // reorgs and fresh captures.
  let covered: Map<number, bigint>;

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

  // `fork` distinguishes content: the same checkpoint numbers on a different fork carry different archive roots,
  // as after a reorg.
  const checkpoints = (count: number, fork = 'a'): Checkpoint[] =>
    Array.from(
      { length: count },
      (_, i) => ({ number: CheckpointNumber(i + 1), archive: { root: `0x${fork}${i + 1}` } }) as unknown as Checkpoint,
    );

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

  // Serves `firstProver` from `covered`, honoring the pinned read block: a record is visible only at or after
  // the block it landed in.
  const HEAD = 1_000n;
  const pool = {
    client: { getBlockNumber: () => Promise.resolve(HEAD) },
    firstProver: (checkpointNumber: CheckpointNumber, { blockNumber }: { blockNumber: bigint }) => {
      const recordedAt = covered.get(Number(checkpointNumber));
      return Promise.resolve(
        recordedAt !== undefined && recordedAt <= blockNumber ? EthAddress.random() : EthAddress.ZERO,
      );
    },
  } as any;

  const makeTracker = (provingCostPerCheckpoint: bigint) =>
    new EpochProfitTracker({
      discoverer: { discover } as any,
      pool,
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
    covered = new Map();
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

  it('declines a prefix with no tipped withdrawals without pricing it', async () => {
    discover.mockImplementation(() => Promise.resolve([]));
    const decision = await makeTracker(0n).evaluate(EpochNumber(1), checkpoints(1));
    expect(decision.submit).toBe(false);
    expect(decision.reason).toBe('no claimable tips');
  });

  it('excludes a claim whose checkpoint an on-chain first prover already covers', async () => {
    covered.set(1, 900n);
    const decision = await makeTracker(0n).evaluate(EpochNumber(1), checkpoints(1));
    expect(decision.submit).toBe(false);
    expect(decision.reason).toBe('no claimable tips');
  });

  it('respects a first-prover record landed in the newest head block', async () => {
    // A capture in the head block itself must suppress submission: lagging the read behind the head would spend
    // proving compute on an already-captured prefix.
    covered.set(1, HEAD);
    const decision = await makeTracker(0n).evaluate(EpochNumber(1), checkpoints(1));
    expect(decision.submit).toBe(false);
    expect(decision.reason).toBe('no claimable tips');
  });

  it('rediscovers instead of serving cached claims when a reorg replaced checkpoint content', async () => {
    const tracker = makeTracker(0n);
    const first = await tracker.evaluate(EpochNumber(1), checkpoints(1));
    expect(first.details?.profit).toBe(800_000n);

    // A reorg replaces the epoch's content under the same checkpoint numbers. The tracker gets no external
    // signal; the archive-root check alone must retire the cached claims and rediscover the entire delivered
    // prefix from the new content.
    discover.mockImplementation(() => Promise.resolve([claim(500_000n)]));
    const afterReorg = await tracker.evaluate(EpochNumber(1), checkpoints(2, 'b'));

    expect(discover).toHaveBeenCalledTimes(2);
    expect((discover.mock.calls[1] as unknown[])[1]).toHaveLength(2); // both checkpoints rediscovered
    // 500_000 reward − 200_000 claim-batch gas: the stale 1_000_000 claim is gone from the estimate.
    expect(afterReorg.details?.profit).toBe(300_000n);
  });

  it('re-includes the claim once a reorg drops the first-prover coverage', async () => {
    const tracker = makeTracker(0n);

    // First-prover coverage suppresses the only claim, so the prefix looks unprofitable.
    covered.set(1, 900n);
    const suppressed = await tracker.evaluate(EpochNumber(1), checkpoints(1));
    expect(suppressed.submit).toBe(false);

    // An L1 reorg drops the FirstProverRecorded event without touching the checkpoints themselves. The next
    // evaluation must re-read coverage and re-expose the cached claim rather than stay suppressed.
    covered.delete(1);
    const restored = await tracker.evaluate(EpochNumber(1), checkpoints(1));
    expect(restored.submit).toBe(true);
    expect(restored.details?.profit).toBe(800_000n);
    // The claim was discovered during the suppressed evaluation and served from cache here, not rediscovered.
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('excludes a portal whose subsidy quote fails; the others still price and submit', async () => {
    const makePortal = (quoteBatch: () => Promise<{ subsidy: bigint }>): ProverPortalConfig =>
      ({
        context: { l1Portal: EthAddress.random(), token, l2Portal: undefined, subsidyManager: EthAddress.random() },
        adaptor: {},
        subsidyModel: { quoteBatch },
        policy: {},
      }) as unknown as ProverPortalConfig;

    const claimFor = (p: ProverPortalConfig, tip: bigint): DiscoveredClaim =>
      ({
        portalId: portalId(p.context.l1Portal),
        checkpointNumber: CheckpointNumber(1),
        rewardContext: { tip } as any,
        txRef: {} as any,
        withdrawalIndex: 0,
        leafId: 1n,
      }) as DiscoveredClaim;

    const healthy = makePortal(() => Promise.resolve({ subsidy: 0n }));
    const broken = makePortal(() => Promise.reject(new Error('WrongPortal')));
    const claims = [claimFor(healthy, 10_000_000n), claimFor(broken, 10_000_000n)];

    const tracker = new EpochProfitTracker({
      discoverer: { discover: () => Promise.resolve(claims) } as any,
      pool,
      portals: [healthy, broken],
      priceOracle,
      defaultClaimPolicy: {
        minClaimReward: 0n,
        minBatchReward: 0n,
        minClaimProfit: 0n,
        minClaimProfitMarginBps: 0n,
        minBatchProfit: 0n,
        minBatchProfitMarginBps: 0n,
      },
      rollupSubmitEpochProofGas: 0n,
      batchGasLimit: L1_TRANSACTION_GAS_CAP,
      minEpochProfit: 0n,
      minEpochProfitMarginBps: 0n,
      provingCostPerCheckpoint: 0n,
    } satisfies EpochProfitTrackerOptions);

    const decision = await tracker.evaluate(EpochNumber(1), checkpoints(2));

    expect(decision.submit).toBe(true);
    expect(decision.details?.claimCount).toBe(1);
  });
});
