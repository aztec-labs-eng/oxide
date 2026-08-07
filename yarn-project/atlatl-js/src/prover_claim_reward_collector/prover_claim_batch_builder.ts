import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';

import { PoolContract, ProverClaim, toProverClaimArgs } from '@oxide/l1-contracts/pool.js';

import { PriceOracle } from '../price_oracle/index.js';
import {
  BuildProverClaimResult,
  ClaimPolicy,
  DiscoveredClaim,
  ProverClaimDiscoverer,
  ProverClaimPortalConfig,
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
  batchGasLimit: bigint;
  /** Submitter EOA the `processProverClaims` gas simulation runs as. Must be the prover. */
  senderAddress: EthAddress;
  /** Called once when a range's background persist fails; the builder then rejects the next `onRange`. */
  onFatal?: (err: unknown) => void;
  log?: Logger;
}

type BuiltClaim = DiscoveredClaim & { proverClaim: ProverClaim };

/** Terminal state of one claim's assembly. `excluded` is permanent, so the range still completes; `unresolved` is not,
 *  so it holds the checkpoint back. */
type AssembledClaim =
  | { status: 'success'; claim: BuiltClaim }
  | { status: 'excluded' }
  | { status: 'unresolved'; reason: string };

/** What a portal contributed to a range: the confirmations to await, and whether every claim reached a terminal
 *  classification. An incomplete portal must not let the range's checkpoint persist. */
interface PortalBatchOutcome {
  confirmed: Promise<void>[];
  complete: boolean;
}

export class ProverClaimBatchBuilder {
  private readonly portals = new Map<string, ProverClaimPortalConfig>();
  private readonly log: Logger;
  // Persists checkpoints in range order, each only after all of that range's txs are `confirmations` deep.
  private persistChain: Promise<void> = Promise.resolve();
  private fatal?: Error;

  constructor(private readonly options: ProverClaimBatchBuilderOptions) {
    for (const portal of options.portals) {
      this.portals.set(portalId(portal.context.l1Portal), portal);
    }
    this.log = options.log ?? createLogger('atlatl:prover-claim-batch-builder');
  }

  async onRange(range: CapturedRange): Promise<void> {
    if (this.fatal) {
      throw this.fatal;
    }
    const inRangeCheckpoints = range.epochCheckpoints.filter(c => c.number >= range.rangeStartCheckpoint);
    const claims = await this.options.discoverer.discover(range.epoch, inRangeCheckpoints, range.epochCheckpoints);

    const byPortal = new Map<string, DiscoveredClaim[]>();
    for (const claim of claims) {
      (byPortal.get(claim.portalId) ?? byPortal.set(claim.portalId, []).get(claim.portalId)!).push(claim);
    }

    const proofLength = BigInt(range.epochCheckpoints.length);
    const confirmed: Promise<void>[] = [];
    let complete = true;
    for (const [id, portalClaims] of byPortal) {
      try {
        const outcome = await this.buildPortalBatch(this.portals.get(id)!, portalClaims, proofLength);
        confirmed.push(...outcome.confirmed);
        complete &&= outcome.complete;
      } catch (err) {
        // A portal-scoped failure must not block the other portals, but it does leave this range incomplete.
        this.log.error(`Failed to build prover claim batch for portal ${id}: ${err}`);
        complete = false;
      }
    }

    // The captured checkpoint is the last in the proven prefix. Persist it off the submission path, but only after
    // this range's txs are all deep and every prior range's checkpoint has persisted — keeping checkpoints monotonic.
    const lastCheckpoint = range.epochCheckpoints[range.epochCheckpoints.length - 1].number;
    this.persistChain = this.persistChain.then(async () => {
      await Promise.all(confirmed);
      // The cursor is a high-water mark of completed work, so it may only pass claims that reached a terminal state.
      // Advancing over an unresolved claim would strand its reward: the range is never scanned again. Stop instead and
      // let a restart replay the range; `filterUnclaimed` drops whatever already landed.
      if (!complete) {
        throw new Error(
          `Range ending at checkpoint ${lastCheckpoint} left prover claims unresolved; not advancing the cursor`,
        );
      }
      await this.options.store.setLastProcessedCheckpoint(lastCheckpoint);
    });
    void this.persistChain.catch(err => {
      if (!this.fatal) {
        this.fatal = err;
        this.options.onFatal?.(err);
      }
    });
  }

  private async buildPortalBatch(
    portal: ProverClaimPortalConfig,
    claims: DiscoveredClaim[],
    proofLength: bigint,
  ): Promise<PortalBatchOutcome> {
    const confirmed: Promise<void>[] = [];
    // Drop any already claimed on-chain (e.g. a prior run landed but its checkpoint wasn't persisted).
    const unclaimed = await this.filterUnclaimed(portal, claims);
    if (unclaimed.length === 0) {
      return { confirmed, complete: true };
    }

    // One claim's fate never decides another's: a claim the adaptor permanently refuses is excluded on its own, and
    // the rest of the portal's batch still publishes.
    const assembled = await Promise.all(unclaimed.map(claim => this.assembleClaim(portal, claim, proofLength)));
    const built = assembled
      .filter((a): a is Extract<AssembledClaim, { status: 'success' }> => a.status === 'success')
      .map(a => a.claim);
    // Publish what did build even when a sibling is unresolved — the reward is real, and the replay filters it out.
    const complete = assembled.every(a => a.status !== 'unresolved');

    const policy = { ...this.options.defaultClaimPolicy, ...portal.policy };
    const poolContract = this.options.pool.getContract();
    const account = this.options.senderAddress.toString();

    // Real tx gas from simulating the actual `processProverClaims` call for the tentative batch.
    const estimateGas = (_contexts: unknown, subset: typeof built): Promise<bigint> => {
      if (subset.length === 0) {
        return Promise.resolve(0n);
      }
      const args = [
        portal.context.l1Portal.toString(),
        portal.context.subsidyManager.toString(),
        subset.map(c => toProverClaimArgs(c.proverClaim)),
      ] as const;
      return poolContract.estimateGas.processProverClaims(args, { account });
    };

    // A range can hold more claims than the item and tx-gas caps admit in one tx, so publish batch after
    // batch until the remainder is empty or no longer worth a tx.
    // The claims were profitable when submitting the partial proof, but the subsidy and the price may have
    // changed since.
    // TODO: Save the unprofitable batch/messages and try again later. They can be evaluated with other batches.
    let remaining = built;
    while (remaining.length > 0) {
      const { candidates } = await estimateBatchProfit({
        portal,
        claims: remaining,
        priceOracle: this.options.priceOracle,
        policy,
        batchGasLimit: this.options.batchGasLimit,
        estimateGas,
      });

      if (candidates.length === 0) {
        return { confirmed, complete };
      }

      const published = await this.options.publisher.publish(
        portal,
        candidates.map(c => c.proverClaim),
      );
      confirmed.push(published.confirmed);

      const publishedSet = new Set(candidates);
      remaining = remaining.filter(c => !publishedSet.has(c));
    }
    return { confirmed, complete };
  }

  /** Assemble one claim. A permanent refusal excludes only that claim and the range still completes; a transient one
   *  leaves the range unresolved, so the cursor holds and a restart replays the range. */
  private async assembleClaim(
    portal: ProverClaimPortalConfig,
    claim: DiscoveredClaim,
    proofLength: bigint,
  ): Promise<AssembledClaim> {
    const where = `withdrawal ${claim.withdrawalIndex} in ${claim.txRef.txHash}`;
    const result = await this.buildClaimData(portal, claim, proofLength);
    if (result.status === 'success') {
      return { status: 'success', claim: { ...claim, proverClaim: result.proverClaim } };
    }
    if (result.status === 'error') {
      this.log.warn(`Excluding prover claim for ${where}`, { reason: result.reason });
      return { status: 'excluded' };
    }
    this.log.error(`Prover claim for ${where} is unresolved: ${result.reason}`);
    return { status: 'unresolved', reason: result.reason };
  }

  /** Fail closed on an adaptor that throws instead of classifying: an unclassified failure holds the cursor rather
   *  than aborting the portal's whole batch, so one bad claim can never strand its siblings' rewards. */
  private async buildClaimData(
    portal: ProverClaimPortalConfig,
    claim: DiscoveredClaim,
    proofLength: bigint,
  ): Promise<BuildProverClaimResult> {
    try {
      return await portal.adaptor.buildProverClaimData(claim.txRef, claim.withdrawalIndex, proofLength, portal.context);
    } catch (err: any) {
      return { status: 'retry', reason: `adaptor threw instead of classifying: ${err?.message ?? err}` };
    }
  }

  async stop(): Promise<void> {
    // Await all pending checkpoint persists, swallowing errors, for clean shutdown.
    await this.persistChain.catch(() => {});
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
