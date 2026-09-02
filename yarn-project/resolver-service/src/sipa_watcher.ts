import { createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';
import { TxHash, TxStatus } from '@aztec/stdlib/tx';

import { AccountRegistryAbi } from '@oxide/l1-contracts';
import { DEFAULT_MAX_REORG_DEPTH } from '@oxide/watcher-lib/cursor';
import type { TransferEventStore } from '@oxide/watcher-lib/event-store';
import type { TransferIngester } from '@oxide/watcher-lib/ingester';
import { type SipaScreener, UnscreenableSipaError } from '@oxide/watcher-lib/sanctions';

import type { Address, PublicClient } from 'viem';

import type { ResolverConfig } from './config.js';
import { dayFromTimestamp } from './day.js';
import type { ProofJobQueue } from './proof_job_queue.js';
import type { ResolverStore } from './resolver_store.js';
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
  broadcaster: SipaBroadcaster;
  transferStore: TransferEventStore;
  transferIngester: TransferIngester;
  /** Resolves the L2 status of a broadcast tx (used to detect finalized/dropped broadcasts). */
  getTxStatus: (txHash: TxHash) => Promise<TxStatus>;
  sipaScreener: SipaScreener;
  /** Absent when no queue is configured: the proof cache is then off and the watcher posts no jobs. */
  proofJobQueue?: ProofJobQueue;
  now?: () => Date;
  telemetry?: ResolverTelemetry;
  log: ReturnType<typeof createLogger>;
};

/** Polls L1 for deposit-token transfers into unfunded SIPAs, flips them to funded, then broadcasts them to L2. */
export class SIPAWatcher {
  private runner?: RunningPromise;
  private pollCount = 0;
  /** UTC day of the latest polled L1 block. Undefined before the first poll; the backlog gauge reads it. */
  private day?: number;

  constructor(private readonly deps: WatcherDeps) {}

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

    const day = dayFromTimestamp(timestamp!);
    this.day = day;
    // Proof-cache upkeep. Both steps are best-effort: a failure here must never delay deposit watching, and the next
    // poll retries from the cursor either step advanced.
    try {
      await this.#ingestRegistrations(chainTip);
    } catch (err) {
      log.error(`registration ingest failed, will retry: ${(err as Error).message}`);
    }
    try {
      await this.#sweep(day);
    } catch (err) {
      log.error(`proof-cache sweep failed, will retry: ${(err as Error).message}`);
    }

    // `#reconcileBroadcast` checks if broadcast txs dropped and reverts resolution state back to FUNDED if so. Hence
    // calling it before #broadcastFunded lets those reverts re-submit in the same poll instead of the next one.
    if (this.pollCount % RECONCILE_EVERY_N_POLLS === 0) {
      await this.#reconcileBroadcast();
    }
    if (this.pollCount % PRUNE_EVERY_N_POLLS === 0) {
      await this.#prune(day);
    }
    this.pollCount++;
    await this.#broadcastFunded();
    telemetry?.watcherPolled();
  }

  /** UTC day of the latest polled L1 block, or undefined before the first poll. */
  get currentDay(): number | undefined {
    return this.day;
  }

  /**
   * Scans `NameClaimed` from the registry cursor and posts a proof job per user it sees. The scan has its own cursor,
   * outside the deposit scan's, so a registration gap never moves the deposit cursor. A cursor whose block hash no
   * longer matches the chain means a reorg: the scan rewinds a maximum reorg depth and re-reads. Re-read users cost
   * nothing extra — the prover's slot claim turns a duplicate job into one store round trip.
   */
  async #ingestRegistrations(chainTip: bigint): Promise<void> {
    const { store, publicClient, config, proofJobQueue, log } = this.deps;
    if (!proofJobQueue) {
      return;
    }
    const cursor = await store.getRegistryCursor();
    let from = config.registryStartBlock;
    if (cursor) {
      const { hash } = await publicClient.getBlock({ blockNumber: cursor.block });
      from =
        hash === cursor.hash
          ? cursor.block + 1n
          : cursor.block > DEFAULT_MAX_REORG_DEPTH
            ? cursor.block - DEFAULT_MAX_REORG_DEPTH
            : 0n;
    }
    if (from > chainTip) {
      return;
    }
    const to = from + config.logScanWindow - 1n > chainTip ? chainTip : from + config.logScanWindow - 1n;
    const logs = await publicClient.getContractEvents({
      address: config.accountRegistryAddress.toString(),
      abi: AccountRegistryAbi,
      eventName: 'NameClaimed',
      fromBlock: from,
      toBlock: to,
    });

    const seen = new Map<Address, bigint>();
    for (const entry of logs) {
      const userAddress = (entry as unknown as { args: { userAddress: Address } }).args.userAddress;
      const blockNumber = (entry as unknown as { blockNumber: bigint }).blockNumber;
      if (!seen.has(userAddress)) {
        seen.set(userAddress, blockNumber);
      }
    }
    if (seen.size > 0) {
      await store.upsertKnownUsers([...seen].map(([userAddress, seenBlock]) => ({ userAddress, seenBlock })));
      for (const userAddress of seen.keys()) {
        await proofJobQueue.post(userAddress);
      }
      log.info(`registry ingest: ${seen.size} users in blocks ${from}-${to}`);
    }
    const { hash } = await publicClient.getBlock({ blockNumber: to });
    await store.setRegistryCursor(to, hash);
  }

  /**
   * Posts a job for one page of known users per poll, so the whole user set is covered over the day with no burst at
   * midnight. Pops keep active users warm; this catches idle users, failed jobs, and gaps. The cursor restarts when
   * the day changes and stops at the end of the set until then.
   */
  async #sweep(day: number): Promise<void> {
    const { store, config, proofJobQueue } = this.deps;
    if (!proofJobQueue) {
      return;
    }
    const cursor = await store.getSweepCursor();
    const sameDay = cursor?.day === day;
    const page = await store.pageKnownUsers(sameDay ? cursor?.afterUser : undefined, config.sweepPageSize);
    if (page.length === 0) {
      if (!sameDay) {
        // The day rolled over an empty user set: record the day so the next poll does not re-detect the rollover.
        await store.setSweepCursor(day, undefined);
      }
      return;
    }
    for (const userAddress of page) {
      await proofJobQueue.post(userAddress);
    }
    await store.setSweepCursor(day, page[page.length - 1]);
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
    // TODO(benesjan): Shall we try to `BatchCall` these?
    for (const record of await store.getFundedResolutions()) {
      try {
        if (await sipaScreener.isSanctioned(record)) {
          await store.blockResolution(record.sipa);
          telemetry?.broadcastOutcome('blocked');
          log.warn(`sipa ${record.sipa} was funded by or recovers to a sanctioned address, resolution blocked`);
          continue;
        }
        const broadcastTxHash = await broadcaster.broadcast(record);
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
