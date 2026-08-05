import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Logger, createLogger } from '@aztec/foundation/log';
import { Checkpoint } from '@aztec/stdlib/checkpoint';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import { ProverClaimDiscoverer } from '../prover_claim_lib/prover_claim_discoverer.js';
import { DiscoveredClaim, PartialProofDecision } from './types.js';

interface EpochCache {
  toCheckpoint: CheckpointNumber;
  // Archive root of the checkpoint at `toCheckpoint` when the claims were discovered.
  tipArchive: string;
  claims: DiscoveredClaim[];
}

export interface EpochTipTrackerOptions {
  discoverer: ProverClaimDiscoverer;
  pool: PoolContract;
  /**
   * Accrued uncovered prover tips (portal token base units) at which a partial proof is published. The
   * operator calibrates it to cover proving compute plus typical claim gas — off-chain costs no on-chain
   * assertion can measure.
   */
  minEpochReward: bigint;
  log?: Logger;
}

/**
 * Tracks the prover tips accrued in an epoch's canonical prefix and decides when they justify a partial
 * proof: publish once the uncovered accrued tips reach the operator's static threshold. The tips themselves
 * are enforced on-chain when the claims are collected (Pool `RewardFloors`), so no pricing happens here.
 */
export class EpochTipTracker {
  private cache = new Map<EpochNumber, EpochCache>();
  private readonly log: Logger;

  constructor(private readonly options: EpochTipTrackerOptions) {
    this.log = options.log ?? createLogger('atlatl:epoch-tip-tracker');
  }

  /**
   * Decide whether to submit a partial proof for `epoch`'s current `checkpoints`.
   */
  async evaluate(epoch: EpochNumber, checkpoints: Checkpoint[]): Promise<PartialProofDecision> {
    if (!checkpoints.length) {
      return { submit: false, reason: 'no checkpoints' };
    }

    this.evictEpochsBelow(epoch);

    const cached = this.validCache(epoch, checkpoints) ?? { toCheckpoint: CheckpointNumber(0), claims: [] };

    // Discover claims for checkpoints not seen before.
    let claims = cached.claims;
    const newCheckpoints = checkpoints.filter(checkpoint => checkpoint.number > cached.toCheckpoint);
    if (newCheckpoints.length > 0) {
      const newClaims = await this.options.discoverer.discover(epoch, newCheckpoints, checkpoints);
      claims = [...claims, ...newClaims];
    }

    const tip = checkpoints.at(-1)!;
    this.cache.set(epoch, { toCheckpoint: tip.number, tipArchive: tip.archive.root.toString(), claims });

    // Skip claims at or below the highest checkpoint another prover has already captured.
    const lastCovered = await this.coveredThrough(checkpoints);
    const uncovered = claims.filter(claim => claim.checkpointNumber > lastCovered);
    if (uncovered.length === 0) {
      return { submit: false, reason: 'no claimable tips' };
    }

    const accruedTips = uncovered.reduce((sum, claim) => sum + claim.rewardContext.tip, 0n);
    const submit = accruedTips >= this.options.minEpochReward;

    return {
      submit,
      reason: submit ? 'accrued tips reached the reward threshold' : 'accrued tips below the reward threshold',
      details: {
        accruedTips,
        minEpochReward: this.options.minEpochReward,
        claimCount: uncovered.length,
      },
    };
  }

  /**
   * The checkpoint at the cached tip number must exist and carry the cached archive root. A miss means a reorg
   * dropped or replaced content the claims were discovered from, so the cache is dropped and the whole prefix
   * is re-discovered.
   */
  private validCache(epoch: EpochNumber, checkpoints: Checkpoint[]): EpochCache | undefined {
    const cached = this.cache.get(epoch);
    if (!cached) {
      return undefined;
    }
    const tip = checkpoints.find(c => c.number === cached.toCheckpoint);
    if (tip && tip.archive.root.toString() === cached.tipArchive) {
      return cached;
    }
    this.log.debug(`Epoch ${epoch} cached claims no longer match canonical content, rediscovering`);
    this.cache.delete(epoch);
    return undefined;
  }

  /**
   * Highest checkpoint in `checkpoints` already covered by a recorded first prover, or 0 if none.
   *
   * Coverage is read fresh from the L1 head and never stored, so a record later dropped by a reorg suppresses at
   * most the current decision; the next evaluation re-reads and recovers.
   */
  private async coveredThrough(checkpoints: Checkpoint[]): Promise<CheckpointNumber> {
    const head = await this.options.pool.client.getBlockNumber();
    // The common early-proof case has nothing covered, which reads every checkpoint; issue them concurrently.
    // All reads are pinned to one block so the boundary comes from a single consistent snapshot.
    const provers = await Promise.all(
      checkpoints.map(c => this.options.pool.firstProver(c.number, { blockNumber: head })),
    );
    for (let i = checkpoints.length - 1; i >= 0; i--) {
      if (!provers[i].isZero()) {
        this.log.debug(`Checkpoint ${checkpoints[i].number} covered by a recorded first prover`);
        return checkpoints[i].number;
      }
    }
    return CheckpointNumber(0);
  }

  /** Drop cached claims for epochs older than `epoch`: once a newer epoch is being evaluated, the
   *  older ones are finalized and won't be re-evaluated. */
  private evictEpochsBelow(epoch: EpochNumber): void {
    for (const cachedEpoch of this.cache.keys()) {
      if (cachedEpoch < epoch) {
        this.cache.delete(cachedEpoch);
      }
    }
  }
}
