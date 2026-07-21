import { INITIAL_CHECKPOINT_NUMBER, MAX_CHECKPOINTS_PER_EPOCH } from '@aztec/constants';
import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Logger, createLogger } from '@aztec/foundation/log';
import { Checkpoint } from '@aztec/stdlib/checkpoint';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import type { WatchContractEventReturnType } from 'viem';

import { estimateBatchProfit } from '../prover_claim_lib/profit_estimator.js';
import { ProverClaimDiscoverer } from '../prover_claim_lib/prover_claim_discoverer.js';
import { portalId } from '../withdrawal_processor/types.js';
import { EARLY_SUBMIT__CLAIM_BATCH_BASE_GAS, EARLY_SUBMIT__CLAIM_PER_ITEM_GAS } from './config.js';
import {
  ClaimPolicy,
  DiscoveredClaim,
  PartialProofDecision,
  PriceOracle,
  ProverPortalConfig,
  ProverProfitEstimate,
} from './types.js';

const BPS_DENOMINATOR = 10_000n;

interface EpochCache {
  fromCheckpoint: CheckpointNumber;
  toCheckpoint: CheckpointNumber;
  claims: DiscoveredClaim[];
}

export interface EpochProfitTrackerOptions {
  discoverer: ProverClaimDiscoverer;
  pool: PoolContract;
  rollup: RollupContract;
  portals: ProverPortalConfig[];
  priceOracle: PriceOracle;
  defaultClaimPolicy: ClaimPolicy;
  rollupSubmitEpochProofGas: bigint;
  batchGasLimit: bigint;
  minEpochProfit: bigint;
  minEpochProfitMarginBps: bigint;
  log?: Logger;
}

export class EpochProfitTracker {
  private readonly portals = new Map<string, ProverPortalConfig>();
  private cache = new Map<EpochNumber, EpochCache>();
  private lastCovered = CheckpointNumber(0); // Initial checkpoint number is 1.
  private readonly log: Logger;
  private unwatch?: WatchContractEventReturnType;

  constructor(private readonly options: EpochProfitTrackerOptions) {
    for (const portal of options.portals) {
      this.portals.set(portalId(portal.context.l1Portal), portal);
    }

    this.log = options.log ?? createLogger('atlatl:epoch-profit-tracker');
  }

  async start(): Promise<void> {
    if (this.unwatch) {
      throw new Error('EpochProfitTracker already started');
    }
    // Subscribe first so startup does not miss new captures.
    this.unwatch = this.options.pool.listenToFirstProverRecorded(({ checkpointNumber }) => {
      this.log.debug(`Checkpoint ${checkpointNumber} covered by a recorded first prover`);
      this.lastCovered = CheckpointNumber(Math.max(this.lastCovered, checkpointNumber));
    });
    // Then backfill the highest first-prover checkpoint in the current epoch window.
    const { pending, proven } = await this.options.rollup.getTips();
    const minFirstCheckpoint = Math.max(pending - MAX_CHECKPOINTS_PER_EPOCH + 1, INITIAL_CHECKPOINT_NUMBER);
    for (let checkpointNumber = proven; checkpointNumber >= minFirstCheckpoint; checkpointNumber--) {
      const firstProver = await this.options.pool.firstProver(checkpointNumber);
      if (!firstProver.isZero()) {
        this.lastCovered = CheckpointNumber(Math.max(this.lastCovered, checkpointNumber));
        break;
      }
    }
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = undefined;
  }

  handleReorg(): void {
    if (this.cache.size > 0) {
      this.log.debug(`Reorg: clearing discovery cache for ${this.cache.size} epoch(s)`);
      this.cache.clear();
    }
  }

  /**
   * Decide whether to submit a partial proof for `epoch`'s current `checkpoints`.
   */
  async evaluate(epoch: EpochNumber, checkpoints: Checkpoint[]): Promise<PartialProofDecision> {
    if (!checkpoints.length) {
      return { submit: false, reason: 'no checkpoints' };
    }

    this.evictEpochsBelow(epoch);

    const fromCheckpoint = checkpoints[0].number;
    const toCheckpoint = checkpoints[checkpoints.length - 1].number;

    const lastCovered = this.lastCovered;

    const cached = this.cache.get(epoch) ?? {
      fromCheckpoint: CheckpointNumber(0),
      toCheckpoint: CheckpointNumber(0),
      claims: [],
    };

    // Excludes covered claims.
    const claims = cached.claims.filter(claim => claim.checkpointNumber > lastCovered);
    // Discovers claims for any newly-arrived uncovered checkpoints.
    const newCheckpoints = checkpoints.filter(
      checkpoint => checkpoint.number > cached.toCheckpoint && checkpoint.number > lastCovered,
    );
    if (newCheckpoints.length > 0) {
      const newClaims = await this.options.discoverer.discover(epoch, newCheckpoints, checkpoints);
      claims.push(...newClaims);
    }

    this.cache.set(epoch, {
      fromCheckpoint,
      toCheckpoint,
      claims,
    });

    // Reprices the claims to compute profit.
    const { estimate, submit } = await this.computeProfit(claims);

    if (this.lastCovered !== lastCovered) {
      return { submit: false, reason: 'coverage changed during evaluation' };
    }

    return {
      submit,
      reason: submit ? 'profitable' : 'unprofitable',
      details: {
        profit: estimate.profit,
        totalRewardValue: estimate.rewardValue,
        totalGasCostValue: estimate.gasCostValue,
        totalGas: estimate.gas,
        claimCount: estimate.claimCount,
      },
    };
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

  private async computeProfit(claims: DiscoveredClaim[]): Promise<{ estimate: ProverProfitEstimate; submit: boolean }> {
    const byPortal = new Map<string, DiscoveredClaim[]>();
    for (const claim of claims) {
      const group = byPortal.get(claim.portalId) ?? [];
      group.push(claim);
      byPortal.set(claim.portalId, group);
    }

    const groups = [...byPortal.entries()];
    const settled = await Promise.allSettled(
      groups.map(async ([, portalClaims]) => {
        const portal = this.portals.get(portalClaims[0].portalId)!;
        return await estimateBatchProfit({
          portal,
          claims: portalClaims,
          priceOracle: this.options.priceOracle,
          policy: {
            ...this.options.defaultClaimPolicy,
            ...portal.policy,
          },
          batchGasLimit: this.options.batchGasLimit,
          // Forward-looking: the epoch isn't proven yet, so the claim batch can't be simulated. Price it
          // coarsely from constants.
          estimateGas: contexts =>
            Promise.resolve(
              EARLY_SUBMIT__CLAIM_BATCH_BASE_GAS + EARLY_SUBMIT__CLAIM_PER_ITEM_GAS * BigInt(contexts.length),
            ),
        });
      }),
    );
    // A portal whose pricing fails contributes nothing: reward is understated, never overstated, and the
    // other portals still count toward the epoch's profit.
    const portalEstimates = settled.flatMap((result, i) => {
      if (result.status === 'rejected') {
        this.log.error(`Failed to price prover claims for portal ${groups[i][0]}: ${result.reason}`);
        return [];
      }
      return [result.value];
    });

    const { rewardValue, batchGas, claimCount } = portalEstimates.reduce(
      (acc, estimate) => {
        return {
          rewardValue: acc.rewardValue + estimate.rewardValue,
          batchGas: acc.batchGas + estimate.batchGas,
          claimCount: acc.claimCount + estimate.candidates.length,
        };
      },
      { rewardValue: 0n, batchGas: 0n, claimCount: 0 },
    );

    const gas = batchGas + this.options.rollupSubmitEpochProofGas;
    const gasCostValue = await this.gasValue(gas);
    const profit = rewardValue - gasCostValue;

    const submit =
      claimCount > 0 &&
      profit >= this.options.minEpochProfit &&
      profit * BPS_DENOMINATOR >= rewardValue * this.options.minEpochProfitMarginBps;

    return { submit, estimate: { profit, rewardValue, gasCostValue, gas, claimCount } };
  }

  private async gasValue(gas: bigint): Promise<bigint> {
    const gasCost = await this.options.priceOracle.getGasCost(gas);
    return await this.options.priceOracle.getNativeTokenPrice(gasCost);
  }
}
