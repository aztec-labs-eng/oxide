import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';

import { PoolContract, toProverClaimArgs } from '@oxide/l1-contracts/pool.js';

import { maxUint256 } from 'viem';

import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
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
  priceOracle: ChainlinkPriceOracle;
  /** The per-gas price the batch tx is expected to pay. */
  getEffectiveGasPriceWei: () => Promise<bigint>;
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
    for (const [id, portalClaims] of byPortal) {
      try {
        confirmed.push(...(await this.buildPortalBatch(this.portals.get(id)!, portalClaims, proofLength)));
      } catch (err) {
        // A portal-scoped failure must not block the range: the other portals still publish and the
        // checkpoint still advances. The failed portal's claims in this range are skipped; they stay
        // claimable through the Pool by hand.
        this.log.error(`Failed to build prover claim batch for portal ${id}: ${err}`);
      }
    }

    // The captured checkpoint is the last in the proven prefix. Persist it off the submission path, but only after
    // this range's txs are all deep and every prior range's checkpoint has persisted — keeping checkpoints monotonic.
    const lastCheckpoint = range.epochCheckpoints[range.epochCheckpoints.length - 1].number;
    this.persistChain = this.persistChain.then(async () => {
      await Promise.all(confirmed);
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
  ): Promise<Promise<void>[]> {
    const confirmed: Promise<void>[] = [];
    // Drop any already claimed on-chain (e.g. a prior run landed but its checkpoint wasn't persisted).
    const unclaimed = await this.filterUnclaimed(portal, claims);
    if (unclaimed.length === 0) {
      return confirmed;
    }

    const assembled = await Promise.all(
      unclaimed.map(async claim => {
        let result: BuildProverClaimResult;
        try {
          result = await portal.adaptor.buildProverClaimData(
            claim.txRef,
            claim.withdrawalIndex,
            proofLength,
            portal.context,
          );
        } catch (err) {
          // Anyone can publish a withdrawal log the signer refuses, so exclude just that claim and keep its honest
          // siblings. The tip stays unclaimable — log loud enough to hand-claim it through the Pool.
          this.log.error(
            `Dropping prover claim for withdrawal ${claim.withdrawalIndex} in ${claim.txRef.txHash} ` +
              `(tip ${claim.rewardContext.tip}): ${err}`,
          );
          return undefined;
        }
        if (result.status === 'error') {
          this.log.warn(`Excluding prover claim for withdrawal ${claim.withdrawalIndex} in ${claim.txRef.txHash}`, {
            reason: result.reason,
          });
          return undefined;
        }
        return { ...claim, proverClaim: result.proverClaim };
      }),
    );
    const built = assembled.filter((claim): claim is NonNullable<typeof claim> => claim !== undefined);

    const policy = { ...this.options.defaultClaimPolicy, ...portal.policy };
    const poolContract = this.options.pool.getContract();
    const account = this.options.senderAddress.toString();

    // Both numbers come from the real `processProverClaims` call: `estimateGas` for the tx gas, and a
    // simulation for the subsidy. The manager prices the batch from the gas the Pool measures with
    // `gasleft()`, so the simulation returns exactly what the submitted tx will pay.
    const quote = async (
      subset: readonly (typeof built)[number][],
      effectiveGasPriceWei: bigint,
    ): Promise<{ totalGas: bigint; subsidy: bigint }> => {
      if (subset.length === 0) {
        return { totalGas: 0n, subsidy: 0n };
      }
      const args = [
        portal.context.l1Portal.toString(),
        portal.context.subsidyManager.toString(),
        subset.map(c => toProverClaimArgs(c.proverClaim)),
      ] as const;
      const totalGas = await poolContract.estimateGas.processProverClaims(args, { account });
      // A non-zero gas price makes the node check the sender's balance, so override it.
      const { result } = await poolContract.simulate.processProverClaims(args, {
        account,
        gasPrice: effectiveGasPriceWei,
        stateOverride: [{ address: account, balance: maxUint256 }],
      });
      return { totalGas, subsidy: result };
    };

    // A range can hold more claims than the item and tx-gas caps admit in one tx, so publish batch after
    // batch until the remainder is empty or no longer worth a tx.
    // The claims were profitable when submitting the partial proof, but the subsidy and the price may have
    // changed since.
    // TODO: Save the unprofitable batch/messages and try again later. They can be evaluated with other batches.
    let remaining = built;
    while (remaining.length > 0) {
      // One price per batch: the simulation reimburses at it and the profit check prices against it.
      const effectiveGasPriceWei = await this.options.getEffectiveGasPriceWei();
      const { candidates } = await estimateBatchProfit({
        claims: remaining,
        priceOracle: this.options.priceOracle,
        effectiveGasPriceWei,
        policy,
        batchGasLimit: this.options.batchGasLimit,
        quote: subset => quote(subset, effectiveGasPriceWei),
      });

      if (candidates.length === 0) {
        return confirmed;
      }

      const published = await this.options.publisher.publish(
        portal,
        candidates.map(c => c.proverClaim),
      );
      confirmed.push(published.confirmed);

      const publishedSet = new Set(candidates);
      remaining = remaining.filter(c => !publishedSet.has(c));
    }
    return confirmed;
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
