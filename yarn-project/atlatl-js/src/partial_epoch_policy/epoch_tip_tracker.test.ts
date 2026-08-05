import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Checkpoint } from '@aztec/stdlib/checkpoint';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { portalId } from '../types.js';
import { EpochTipTracker, EpochTipTrackerOptions } from './epoch_tip_tracker.js';
import { DiscoveredClaim } from './types.js';

describe('EpochTipTracker', () => {
  const l1Portal = EthAddress.random();
  let discover: jest.Mock<() => Promise<DiscoveredClaim[]>>;
  // Checkpoint -> L1 block the first-prover record landed in; absent means uncovered. Mutated per test to model
  // reorgs and fresh captures.
  let covered: Map<number, bigint>;

  // A single claim with a fixed tip; only `rewardContext.tip` feeds the decision. Its checkpoint sits above
  // the (zero) covered watermark so it survives filtering.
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

  const makeTracker = (minEpochReward: bigint) =>
    new EpochTipTracker({
      discoverer: { discover } as any,
      pool,
      minEpochReward,
    } satisfies EpochTipTrackerOptions);

  beforeEach(() => {
    covered = new Map();
    discover = jest.fn(() => Promise.resolve([claim(1_000_000n)]));
  });

  it('submits once the accrued tips reach the reward threshold', async () => {
    const decision = await makeTracker(1_000_000n).evaluate(EpochNumber(1), checkpoints(1));
    expect(decision.submit).toBe(true);
    expect(decision.details?.accruedTips).toBe(1_000_000n);
    expect(decision.details?.claimCount).toBe(1);
  });

  it('declines while the accrued tips sit below the reward threshold', async () => {
    const decision = await makeTracker(1_000_001n).evaluate(EpochNumber(1), checkpoints(1));
    expect(decision.submit).toBe(false);
    expect(decision.reason).toBe('accrued tips below the reward threshold');
    expect(decision.details?.accruedTips).toBe(1_000_000n);
  });

  it('sums tips across all uncovered claims', async () => {
    discover.mockImplementation(() => Promise.resolve([claim(600_000n), claim(500_000n)]));
    const decision = await makeTracker(1_000_000n).evaluate(EpochNumber(1), checkpoints(1));
    expect(decision.submit).toBe(true);
    expect(decision.details?.accruedTips).toBe(1_100_000n);
  });

  it('declines a prefix with no tipped withdrawals', async () => {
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
    expect(first.details?.accruedTips).toBe(1_000_000n);

    // A reorg replaces the epoch's content under the same checkpoint numbers. The tracker gets no external
    // signal; the archive-root check alone must retire the cached claims and rediscover the entire delivered
    // prefix from the new content.
    discover.mockImplementation(() => Promise.resolve([claim(500_000n)]));
    const afterReorg = await tracker.evaluate(EpochNumber(1), checkpoints(2, 'b'));

    expect(discover).toHaveBeenCalledTimes(2);
    expect((discover.mock.calls[1] as unknown[])[1]).toHaveLength(2); // both checkpoints rediscovered
    // The stale 1_000_000 claim is gone from the accrued tips.
    expect(afterReorg.details?.accruedTips).toBe(500_000n);
  });

  it('re-includes the claim once a reorg drops the first-prover coverage', async () => {
    const tracker = makeTracker(0n);

    // First-prover coverage suppresses the only claim.
    covered.set(1, 900n);
    const suppressed = await tracker.evaluate(EpochNumber(1), checkpoints(1));
    expect(suppressed.submit).toBe(false);

    // An L1 reorg drops the FirstProverRecorded event without touching the checkpoints themselves. The next
    // evaluation must re-read coverage and re-expose the cached claim rather than stay suppressed.
    covered.delete(1);
    const restored = await tracker.evaluate(EpochNumber(1), checkpoints(1));
    expect(restored.submit).toBe(true);
    expect(restored.details?.accruedTips).toBe(1_000_000n);
    // The claim was discovered during the suppressed evaluation and served from cache here, not rediscovered.
    expect(discover).toHaveBeenCalledTimes(1);
  });
});
