import { INITIAL_CHECKPOINT_NUMBER, MAX_CHECKPOINTS_PER_EPOCH } from '@aztec/constants';
import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { ViemClient } from '@aztec/ethereum/types';
import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { Checkpoint } from '@aztec/stdlib/checkpoint';

import { PoolContract } from '@oxide/l1-contracts/pool.js';
import { SubsidyManagerContract } from '@oxide/l1-contracts/subsidy_manager.js';

import type { WatchContractEventReturnType } from 'viem';

import { portalId } from '../withdrawal_processor/types.js';
import { ProverClaimDiscoverer } from './prover_claim_discoverer.js';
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
  l1Client: ViemClient;
  rollupSubmitEpochProofGas: bigint;
  baseBatchGas: bigint;
  perClaimGas: bigint;
  minEpochProfit: bigint;
  minEpochProfitMarginBps: bigint;
  defaultMinClaimProfit: bigint;
  defaultMinClaimProfitMarginBps: bigint;
  log?: Logger;
}

export class EpochProfitTracker {
  private readonly portals = new Map<string, ProverPortalConfig>();
  private readonly subsidyManagers = new Map<string, SubsidyManagerContract>();
  private cache = new Map<EpochNumber, EpochCache>();
  private lastCovered = CheckpointNumber(0); // Initial checkpoint number is 1.
  private readonly log: Logger;
  private unwatch?: WatchContractEventReturnType;

  constructor(private readonly options: EpochProfitTrackerOptions) {
    for (const portal of options.portals) {
      const id = portalId(portal.context.l1Portal);
      this.portals.set(id, portal);
      const contract = new SubsidyManagerContract(options.l1Client, portal.context.subsidyManager);
      this.subsidyManagers.set(id, contract);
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

    const portalEstimates = await Promise.all(
      byPortal.values().map(async portalClaims => {
        const portal = this.portals.get(portalClaims[0].portalId)!;
        return await this.settlePortal(portal, portalClaims);
      }),
    );

    const { rewardValue, batchGas, claimCount } = portalEstimates.reduce(
      (acc, estimate) => {
        return {
          rewardValue: acc.rewardValue + estimate.rewardValue,
          batchGas: acc.batchGas + estimate.batchGas,
          claimCount: acc.claimCount + estimate.claimCount,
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

  /** Filter one portal's claims by per-claim profitability and total the batch reward + gas. */
  private async settlePortal(
    portal: ProverPortalConfig,
    claims: DiscoveredClaim[],
  ): Promise<{ rewardValue: bigint; batchGas: bigint; claimCount: number }> {
    const subsidyManager = this.subsidyManagers.get(portalId(portal.context.l1Portal))!;
    const token = portal.context.token;
    const policy = this.resolveClaimPolicy(portal.policy);

    let claimGas = 0n;
    let totalReward = 0n;
    let totalSubsidy = 0n;
    let claimCount = 0;

    for (const { operationGas, rewardContext } of claims) {
      const subsidy = await subsidyManager.proverSubsidy(portal.context.l1Portal, rewardContext, totalSubsidy);
      // TODO: Cache subsidy.
      const reward = rewardContext.tip + subsidy;
      if (reward === 0n) {
        continue;
      }
      const gas = this.options.perClaimGas + portal.gasModel.subsidyGas + operationGas;
      const [rewardValue, gasCostValue] = await Promise.all([this.tokenValue(token, reward), this.gasValue(gas)]);
      const profit = rewardValue - gasCostValue;
      if (profit < policy.minClaimProfit || profit * BPS_DENOMINATOR < rewardValue * policy.minClaimProfitMarginBps) {
        continue;
      }
      claimGas += gas;
      totalReward += reward;
      totalSubsidy += subsidy;
      claimCount += 1;
    }

    if (claimCount === 0) {
      return { rewardValue: 0n, batchGas: 0n, claimCount };
    }

    let batchGas = this.options.baseBatchGas + claimGas;
    if (totalSubsidy > 0n) {
      batchGas += portal.gasModel.subsideReleaseFundsGas;
    }
    if (totalReward > totalSubsidy) {
      batchGas += portal.gasModel.releaseFundsGas;
    }

    const rewardValue = await this.tokenValue(token, totalReward);

    return { rewardValue, batchGas, claimCount };
  }

  private async tokenValue(token: EthAddress, amount: bigint): Promise<bigint> {
    return await this.options.priceOracle.getTokenPrice(token, amount);
  }

  private async gasValue(gas: bigint): Promise<bigint> {
    const gasCost = await this.options.priceOracle.getGasCost(gas);
    return await this.options.priceOracle.getNativeTokenPrice(gasCost);
  }

  private resolveClaimPolicy(policy?: Partial<ClaimPolicy>): ClaimPolicy {
    return {
      minClaimProfit: policy?.minClaimProfit ?? this.options.defaultMinClaimProfit,
      minClaimProfitMarginBps: policy?.minClaimProfitMarginBps ?? this.options.defaultMinClaimProfitMarginBps,
    };
  }
}
