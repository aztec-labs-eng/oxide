import type { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';
import { TxHash, TxStatus } from '@aztec/stdlib/tx';

import { type BlockRef, DEFAULT_MAX_REORG_DEPTH } from '@oxide/watcher-lib/cursor';
import type { TransferEventStore } from '@oxide/watcher-lib/event-store';
import type { TransferIngester } from '@oxide/watcher-lib/ingester';
import { type SipaScreener, UnscreenableSipaError } from '@oxide/watcher-lib/sanctions';

import { type Address, type PublicClient, erc20Abi } from 'viem';

import type { ResolverConfig } from './config.js';
import { SECONDS_PER_DAY, dayFromTimestamp } from './day.js';
import type { ResolutionRecord, ResolverStore } from './resolver_store.js';
import type { ResolverTelemetry } from './resolver_telemetry.js';
import type { SipaBroadcaster } from './sipa_broadcaster.js';

/** Reconcile BROADCASTED resolutions against L2 once every this many polls. */
const RECONCILE_EVERY_N_POLLS = 10;

/** Prune nonce/expired records ~once a day (assuming the default ~12s poll interval). */
const PRUNE_EVERY_N_POLLS = 7200;

const TRANSFER_RETENTION_DAYS = 7;

export type WatcherDeps = {
  config: ResolverConfig;
  store: ResolverStore;
  publicClient: PublicClient;
  broadcaster: Pick<SipaBroadcaster, 'broadcast'>;
  transferStore: TransferEventStore;
  transferIngester: TransferIngester;
  /** Resolves the L2 status of a broadcast tx (used to detect finalized/dropped broadcasts). */
  getTxStatus: (txHash: TxHash) => Promise<TxStatus>;
  sipaScreener: SipaScreener;
  now?: () => Date;
  telemetry?: ResolverTelemetry;
  log: ReturnType<typeof createLogger>;
};

/** Polls L1 for deposit-token transfers into unfunded SIPAs, flips them to funded, then broadcasts them to L2. */
export class SIPAWatcher {
  private runner?: RunningPromise;
  private pollCount = 0;

  constructor(private readonly deps: WatcherDeps) {}

  /**
   * Pins the configured deposit tokens in the store. For an added token, the rescan starts at the first block of the
   * oldest unfunded resolution's day: the gateway gives a SIPA its day from an L1 block timestamp, so no deposit to
   * that SIPA can be in an earlier block.
   */
  async pinDepositTokens(): Promise<void> {
    const { store, config, log } = this.deps;
    await store.pinDepositTokens(config.depositTokens, async day => {
      const start = await this.#lastBlockBeforeDay(day);
      log.info(`deposit tokens added: rescan unfunded resolutions of day ${day} from block ${start.block + 1n}`);
      return start;
    });
  }

  /** The last block before the first block of `day`, or the tip if no block of `day` exists yet. */
  async #lastBlockBeforeDay(day: number): Promise<BlockRef> {
    const { publicClient } = this.deps;
    const dayStart = BigInt(day) * SECONDS_PER_DAY;
    const tip = await publicClient.getBlock({ blockTag: 'latest' });
    // Binary search for the first block at or after `dayStart`; block timestamps increase with the block number.
    let low = 0n;
    let high = tip.number + 1n;
    while (low < high) {
      const middle = (low + high) / 2n;
      if ((await publicClient.getBlock({ blockNumber: middle })).timestamp >= dayStart) {
        high = middle;
      } else {
        low = middle + 1n;
      }
    }
    const block = low > 0n ? low - 1n : 0n;
    return { block, hash: (await publicClient.getBlock({ blockNumber: block })).hash };
  }

  /**
   * Initialize the scan cursor at the finalized L1 block below the current tip, so the first poll starts from a block
   * no resolution can predate.
   */
  async initScanCursor(): Promise<void> {
    const { store, publicClient, log } = this.deps;
    if (await store.getLastScannedBlock()) {
      return;
    }
    const { number: chainTip } = await publicClient.getBlock({ blockTag: 'latest' });
    const floor = chainTip > DEFAULT_MAX_REORG_DEPTH ? chainTip - DEFAULT_MAX_REORG_DEPTH : 0n;
    // Finalized, so the hash cannot be reorged out from under the first poll's reorg check.
    const { hash } = await publicClient.getBlock({ blockNumber: floor });

    const stranded = await store.getUnfundedSIPAs();
    if (stranded.length > 0) {
      throw new Error(
        `${stranded.length} unfunded SIPAs exist before scan cursor got initialized. This should never happen.`,
      );
    }
    await store.setLastScannedBlock(floor, hash);
    log.info(`scan cursor initialized at ${floor}`);
  }

  /**
   * Mark every unfunded SIPA that received a deposit as funded and broadcast the corresponding SIPAs to L2.
   */
  async pollOnce(): Promise<void> {
    const { store, publicClient, transferStore, transferIngester, config, telemetry, log } = this.deps;

    const { number: chainTip, hash: chainTipHash, timestamp } = await publicClient.getBlock({ blockTag: 'latest' });
    const cursor = await store.getLastScannedBlock();
    if (cursor !== undefined) {
      telemetry?.scanLag(chainTip > cursor.block ? chainTip - cursor.block : 0n);
    }
    await transferIngester.ingestUpTo(chainTip, chainTipHash);

    const unfunded = await store.getUnfundedSIPAs();
    if (unfunded.length > 0) {
      const funded = await transferStore.findRecipients(config.depositTokens, unfunded);
      if (funded.length > 0) {
        await store.flipToFunded(funded);
        funded.forEach(sipa => log.info(`sipa ${sipa} funded`));
        telemetry?.sipasFunded(funded.length);
      }
    }

    await store.setWatcherHeartbeat(this.deps.now?.() ?? new Date());

    // `#reconcileBroadcast` checks if broadcast txs dropped and reverts resolution state back to FUNDED if so. Hence
    // calling it before #broadcastFunded lets those reverts re-submit in the same poll instead of the next one.
    if (this.pollCount % RECONCILE_EVERY_N_POLLS === 0) {
      await this.#reconcileBroadcast();
    }
    if (this.pollCount % PRUNE_EVERY_N_POLLS === 0) {
      await this.#prune(dayFromTimestamp(timestamp!));
    }
    this.pollCount++;
    await this.#broadcastFunded();
    telemetry?.watcherPolled();
  }

  /** Reconcile BROADCASTED resolutions against L2: drop finalized, revert dropped to FUNDED for re-broadcast. */
  async #reconcileBroadcast(): Promise<void> {
    const { store, getTxStatus: txStatus, log } = this.deps;
    for (const record of await store.getBroadcastedResolutions()) {
      if (record.broadcastTxHash === undefined) {
        continue;
      }
      const status = await txStatus(TxHash.fromString(record.broadcastTxHash));
      if (status === TxStatus.FINALIZED) {
        // The broadcast tx got finalized so we can safely drop the resolution.
        await store.pruneFinalized(record.sipa);
      } else if (status === TxStatus.DROPPED) {
        await store.revertToFunded(record.sipa);
        this.deps.telemetry?.broadcastOutcome('dropped');
        log.warn(`SIPA ${record.sipa} broadcast tx dropped, reverting to funded for re-broadcast`);
      }
    }
  }

  /** Drops stale nonce counters, never-funded resolutions, and ingested transfers outside the retention window. */
  async #prune(currentDay: number): Promise<void> {
    const { store, transferStore, log } = this.deps;
    const nonces = await store.pruneNonces(currentDay);
    const resolutions = await store.pruneExpired(currentDay);
    this.deps.telemetry?.sipasExpired(resolutions);
    const transferCutoff = new Date(Date.now() - TRANSFER_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    // Funder rows of resolutions that can still broadcast survive the cutoff: the screen reads them on every
    // attempt, and a resolution can stay FUNDED for longer than the retention window.
    const screened = [...(await store.getFundedResolutions()), ...(await store.getBroadcastedResolutions())];
    const transfers = await transferStore.pruneObservedBefore(
      transferCutoff,
      screened.map(r => r.sipa),
    );
    if (nonces > 0 || resolutions > 0 || transfers > 0) {
      log.info(`pruned ${nonces} nonce counters, ${resolutions} resolutions, and ${transfers} ingested transfers`);
    }
  }

  /**
   * Broadcasts every funded-but-unbroadcast SIPA to L2 unless a sanctioned address funded it or is its recovery
   * address, in which case the resolution is blocked. Failures, screening included, wait for the next poll to retry.
   */
  async #broadcastFunded(): Promise<void> {
    const { store, broadcaster, sipaScreener, telemetry, log } = this.deps;
    for (const record of await store.getFundedResolutions()) {
      try {
        if (await sipaScreener.isSanctioned(record)) {
          await store.blockResolution(record.sipa);
          telemetry?.broadcastOutcome('blocked');
          log.warn(`sipa ${record.sipa} was funded by or recovers to a sanctioned address, resolution blocked`);
          continue;
        }
        const tokens = await this.#fundedTokens(record);
        if (tokens.length === 0) {
          log.warn(`sipa ${record.sipa} is funded but holds no deposit token balance; will retry`);
          continue;
        }
        const broadcastTxHash = await broadcaster.broadcast(record, tokens);
        await store.flipToBroadcasted(record.sipa, broadcastTxHash);
        telemetry?.broadcastOutcome('sent');
      } catch (err) {
        // An unscreenable SIPA means the index has no funder for it: an operator must refill the index (see the
        // README), so it gets its own outcome for an alarm rather than blending into transient failures.
        if (err instanceof UnscreenableSipaError) {
          telemetry?.broadcastOutcome('unscreenable');
          log.error(`${err.message}; will retry every poll until the index holds its funders`);
        } else {
          telemetry?.broadcastOutcome('failed');
          log.error(`processing failed for sipa ${record.sipa}, will retry: ${(err as Error).message}`);
        }
      }
    }
  }

  /**
   * The configured deposit tokens the SIPA holds a balance of. The transfer index says a SIPA is funded but not
   * in which token, and a sweep drains one token, so each funded token gets its own operation.
   */
  async #fundedTokens(record: ResolutionRecord): Promise<EthAddress[]> {
    const { config, publicClient } = this.deps;
    const balances = await Promise.all(
      config.depositTokens.map(token =>
        publicClient.readContract({
          address: token.toString() as Address,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [record.sipa.toString() as Address],
        }),
      ),
    );
    return config.depositTokens.filter((_, i) => balances[i] > 0n);
  }

  async start(): Promise<void> {
    if (this.runner) {
      return;
    }
    // Sets the watcher heartbeat in shared storage so gateways can satisfy requests
    // immediately after `start` rather than after pollIntervalMs
    await this.pollOnce();
    this.deps.telemetry?.watcherStarted();
    this.runner = new RunningPromise(() => this.pollOnce(), this.deps.log, this.deps.config.pollIntervalMs);
    this.runner.start();
  }

  async stop(): Promise<void> {
    await this.runner?.stop();
    this.runner = undefined;
  }
}
