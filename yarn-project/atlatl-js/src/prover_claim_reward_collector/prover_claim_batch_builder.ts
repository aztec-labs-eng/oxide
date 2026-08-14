import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';

import { PoolContract, toProverClaimArgs } from '@oxide/l1-contracts/pool.js';

import { maxUint256 } from 'viem';

import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import {
  BuildProverClaimResult,
  DiscoveredClaim,
  ProverClaimDiscoverer,
  ProverClaimPortalConfig,
  estimateBatchProfit,
} from '../prover_claim_lib/index.js';
import { Binding, portalId } from '../types.js';
import { BatchPublisher } from './batch_publisher.js';
import { PROVER_CLAIM__GAS_PRICE_POLL_INTERVAL_MS } from './config.js';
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
  /** Minimum batch profit in the oracle's common quote currency: a batch below it is not worth a tx. */
  minBatchProfit: bigint;
  batchGasLimit: bigint;
  maxClaimGasPriceWei: bigint;
  /** How often the waiting gate re-reads the gas price. Defaults to PROVER_CLAIM__GAS_PRICE_POLL_INTERVAL_MS. */
  gasPricePollIntervalMs?: number;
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
  private stopping = false;
  // Resolves the gas-wait sleep early so `stop()` does not hang for a full poll interval.
  private wakeGasWait?: () => void;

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
    await this.waitForAffordableGas();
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
    // TODO: Save the unprofitable batch/messages and try again later. They can be evaluated with other batches.
    let remaining = built;
    while (remaining.length > 0) {
      // One price per batch: the simulation reimburses at it and the profit check prices against it.
      const effectiveGasPriceWei = await this.options.getEffectiveGasPriceWei();
      const { candidates } = await estimateBatchProfit({
        claims: remaining,
        priceOracle: this.options.priceOracle,
        effectiveGasPriceWei,
        minBatchProfit: this.options.minBatchProfit,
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
    this.stopping = true;
    this.wakeGasWait?.();
    // Await all pending checkpoint persists, swallowing errors, for clean shutdown.
    await this.persistChain.catch(() => {});
  }

  /** Block until the network gas price is at or below the configured ceiling */
  private async waitForAffordableGas(): Promise<void> {
    const ceiling = this.options.maxClaimGasPriceWei;
    const intervalMs = this.options.gasPricePollIntervalMs ?? PROVER_CLAIM__GAS_PRICE_POLL_INTERVAL_MS;
    while (!this.stopping) {
      const price = await this.options.getEffectiveGasPriceWei();
      if (price <= ceiling) {
        return;
      }
      this.log.info(`Waiting for the gas price ${price} wei to drop to ${ceiling} wei before claiming`);
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          this.wakeGasWait = undefined;
          resolve();
        }, intervalMs);
        this.wakeGasWait = () => {
          clearTimeout(timer);
          this.wakeGasWait = undefined;
          resolve();
        };
      });
    }
    throw new Error('Prover claim builder stopped while waiting for an affordable gas price');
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
