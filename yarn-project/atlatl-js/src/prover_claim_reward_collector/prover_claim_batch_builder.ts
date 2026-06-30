import { Logger, createLogger } from '@aztec/foundation/log';

import { PoolContract } from '@oxide/l1-contracts/pool.js';
import { SubsidyManagerContract } from '@oxide/l1-contracts/subsidy_manager.js';

import { PriceOracle } from '../price_oracle/index.js';
import {
  ClaimPolicy,
  DiscoveredClaim,
  ProverClaimDiscoverer,
  ProverClaimPortalConfig,
  ProverPoolGasModel,
  estimateBatchProfit,
} from '../prover_claim_lib/index.js';
import { Binding, portalId } from '../types.js';
import { BatchPublisher } from './batch_publisher.js';
import { CapturedRange } from './first_prover_tracker.js';
import { ProverClaimStore } from './store.js';

export interface ProverClaimBatchBuilderOptions {
  pool: PoolContract;
  portals: ProverClaimPortalConfig[];
  priceOracle: PriceOracle;
  binding: Binding;
  discoverer: ProverClaimDiscoverer;
  publisher: BatchPublisher;
  store: ProverClaimStore;
  defaultClaimPolicy: ClaimPolicy;
  defaultPoolGasModel: ProverPoolGasModel;
  batchGasLimit: bigint;
  log?: Logger;
}

export class ProverClaimBatchBuilder {
  private readonly portals = new Map<string, ProverClaimPortalConfig>();
  private readonly subsidyManagers = new Map<string, SubsidyManagerContract>();
  private readonly log: Logger;

  constructor(private readonly options: ProverClaimBatchBuilderOptions) {
    for (const portal of options.portals) {
      const id = portalId(portal.context.l1Portal);
      this.portals.set(id, portal);
      this.subsidyManagers.set(id, new SubsidyManagerContract(options.pool.client, portal.context.subsidyManager));
    }
    this.log = options.log ?? createLogger('atlatl:prover-claim-batch-builder');
  }

  async onRange(range: CapturedRange): Promise<void> {
    const inRangeCheckpoints = range.epochCheckpoints.filter(c => c.number >= range.rangeStartCheckpoint);
    const claims = await this.options.discoverer.discover(range.epoch, inRangeCheckpoints, range.epochCheckpoints);

    const byPortal = new Map<string, DiscoveredClaim[]>();
    for (const claim of claims) {
      (byPortal.get(claim.portalId) ?? byPortal.set(claim.portalId, []).get(claim.portalId)!).push(claim);
    }

    const proofLength = BigInt(range.epochCheckpoints.length);
    for (const [id, portalClaims] of byPortal) {
      await this.buildPortalBatch(this.portals.get(id)!, portalClaims, proofLength);
    }

    // Record progress: the captured checkpoint is the last in the proven prefix.
    const lastCheckpoint = range.epochCheckpoints[range.epochCheckpoints.length - 1].number;
    await this.options.store.setLastProcessedCheckpoint(lastCheckpoint);
  }

  private async buildPortalBatch(
    portal: ProverClaimPortalConfig,
    claims: DiscoveredClaim[],
    proofLength: bigint,
  ): Promise<void> {
    const subsidyManager = this.subsidyManagers.get(portalId(portal.context.l1Portal))!;

    // Drop any already claimed on-chain (e.g. a prior run landed but its checkpoint wasn't persisted).
    const unclaimed = await this.filterUnclaimed(portal, claims);
    if (unclaimed.length === 0) {
      return;
    }

    // The batch was profitable when submitting the partial proof. But the subsidy and the price may have changed and
    // it may no longer be profitable.
    // TODO: Save the unprofitable batch/messages and try again later. They can be evaluated with other batches.
    const { candidates } = await estimateBatchProfit({
      portal,
      claims: unclaimed,
      subsidyManager,
      priceOracle: this.options.priceOracle,
      policy: {
        ...this.options.defaultClaimPolicy,
        ...portal.policy,
      },
      poolGasModel: {
        ...this.options.defaultPoolGasModel,
        ...portal.gasModel,
      },
      batchGasLimit: this.options.batchGasLimit,
    });

    if (candidates.length === 0) {
      return;
    }

    const built = await Promise.all(
      candidates.map(claim =>
        portal.adaptor.buildProverClaimData(claim.txRef, claim.withdrawalIndex, proofLength, portal.context),
      ),
    );

    const minProverReward = portal.policy?.minProverReward ?? this.options.defaultClaimPolicy.minProverReward;
    await this.options.publisher.publish(portal, built, minProverReward);
  }

  private async filterUnclaimed(
    portal: ProverClaimPortalConfig,
    claims: DiscoveredClaim[],
  ): Promise<DiscoveredClaim[]> {
    const checked = await Promise.all(
      claims.map(async claim => {
        const claimed = await this.options.pool.claimed(
          portal.context.l1Portal,
          claim.rewardContext.epochNumber,
          claim.leafId,
        );
        return claimed ? undefined : claim;
      }),
    );
    return checked.filter((claim): claim is DiscoveredClaim => claim !== undefined);
  }
}
