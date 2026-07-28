import { createLogger } from '@aztec/foundation/log';
import { TxHash, TxStatus } from '@aztec/stdlib/tx';

import { type Address, type PublicClient, parseAbi } from 'viem';

import type { ResolverConfig } from './config.js';
import { dayFromTimestamp } from './day.js';
import type { ResolverStore } from './resolver_store.js';
import type { SipaBroadcaster } from './sipa_broadcaster.js';

const ERC20_ABI = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)']);

/**
 * Ethereum finalizes 2 epochs (64 slots) behind the chain tip; nothing shallower is reorg-safe, so on a detected reorg
 * we rewind this far to rescan the unfinalized range.
 */
const MAX_REORG_DEPTH = 64n;

/** Reconcile BROADCASTED resolutions against L2 once every this many polls. */
const RECONCILE_EVERY_N_POLLS = 10;

/** Prune nonce/expired records ~once a day (assuming the default ~12s poll interval). */
const PRUNE_EVERY_N_POLLS = 7200;

export type WatcherDeps = {
  config: ResolverConfig;
  store: ResolverStore;
  publicClient: PublicClient;
  broadcaster: SipaBroadcaster;
  /** Resolves the L2 status of a broadcast tx (used to detect finalized/dropped broadcasts). */
  getTxStatus: (txHash: TxHash) => Promise<TxStatus>;
  log: ReturnType<typeof createLogger>;
};

/** Polls L1 for deposit-token transfers into unfunded SIPAs, flips them to funded, then broadcasts them to L2. */
export class SIPAWatcher {
  private timer?: NodeJS.Timeout;
  private running = false;
  private pollCount = 0;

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
    const { number: chainTip } = await publicClient.getBlock();
    const floor = chainTip! > MAX_REORG_DEPTH ? chainTip! - MAX_REORG_DEPTH : 0n;
    // Finalized, so the hash cannot be reorged out from under the first poll's reorg check.
    const { hash } = await publicClient.getBlock({ blockNumber: floor });

    const stranded = await store.getUnfundedSIPAs();
    if (stranded.length > 0) {
      throw new Error(
        `${stranded.length} unfunded SIPAs exist before scan cursor got initialized. This should never happen.`,
      );
    }
    await store.setLastScannedBlock(floor, hash!);
    log.info(`scan cursor initialized at ${floor}`);
  }

  /**
   * Mark every unfunded SIPA that received a deposit as funded and broadcast the corresponding SIPAs to L2.
   */
  async pollOnce(): Promise<void> {
    const { store, publicClient, log } = this.deps;

    const { number: chainTip, hash: chainTipHash, timestamp } = await publicClient.getBlock();

    // Get the `from` block while accounting for possible reorgs.
    const from = await this.#handleReorgGetScanFrom(chainTip!);

    const unfunded = await store.getUnfundedSIPAs();
    if (unfunded.length > 0 && from <= chainTip!) {
      const funded = await this.#scanTransfers(unfunded, from, chainTip!);
      if (funded.length > 0) {
        await store.flipToFunded(funded);
        funded.forEach(sipa => log.info(`sipa ${sipa} funded`));
      }
    }

    await store.setLastScannedBlock(chainTip!, chainTipHash!);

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
        log.warn(`SIPA ${record.sipa} broadcast tx dropped, reverting to funded for re-broadcast`);
      }
    }
  }

  /** Drops stale nonce counters and never-funded resolutions outside the retention window. */
  async #prune(currentDay: number): Promise<void> {
    const { store, log } = this.deps;
    const nonces = await store.pruneNonces(currentDay);
    const resolutions = await store.pruneExpired(currentDay);
    if (nonces > 0 || resolutions > 0) {
      log.info(`pruned ${nonces} nonce counters and ${resolutions} resolutions`);
    }
  }

  /** Detects L1 reorgs and return a new safe block to scan from. */
  async #handleReorgGetScanFrom(chainTip: bigint): Promise<bigint> {
    const { store, publicClient, log } = this.deps;
    const cursor = await store.getLastScannedBlock();
    if (!cursor) {
      throw new Error('scan cursor missing; `initScanCursor` must run before the first poll');
    }
    const { block: lastScannedBlock, hash: lastScannedHash } = cursor;
    // A tip further behind the cursor than any real reorg means a stale or broken RPC node. Fail the
    // poll so the cursor survives instead of being rewound to (and then overwritten with) that tip.
    if (chainTip + MAX_REORG_DEPTH < lastScannedBlock) {
      throw new Error(
        `chain tip ${chainTip} is over ${MAX_REORG_DEPTH} blocks behind the scan cursor ${lastScannedBlock}`,
      );
    }
    const reorged =
      lastScannedBlock > chainTip ||
      (await publicClient.getBlock({ blockNumber: lastScannedBlock })).hash !== lastScannedHash;
    if (!reorged) {
      // Reorg didn't happen so we just return "last scanned + 1"
      return lastScannedBlock + 1n;
    }

    // Reorg happened so we rewind 2 ethereum epochs and scan them again.
    const rewound = lastScannedBlock > MAX_REORG_DEPTH ? lastScannedBlock - MAX_REORG_DEPTH : 0n;
    log.warn(`L1 reorg: rewound scan cursor ${lastScannedBlock} -> ${rewound}`);
    return rewound + 1n;
  }

  /** Broadcasts every funded-but-unbroadcast SIPA to L2; failures wait for the next poll to retry. */
  async #broadcastFunded(): Promise<void> {
    const { store, broadcaster, log } = this.deps;
    // TODO(benesjan): Shall we try to `BatchCall` these?
    for (const record of await store.getFundedResolutions()) {
      try {
        const broadcastTxHash = await broadcaster.broadcast(record);
        await store.flipToBroadcasted(record.sipa, broadcastTxHash);
      } catch (err) {
        log.error(`broadcast failed for sipa ${record.sipa}, will retry: ${(err as Error).message}`);
      }
    }
  }

  /** Returns the SIPAs that received a deposit-token Transfer in [from, to], scanned in windowed chunks. */
  async #scanTransfers(sipas: Address[], from: bigint, to: bigint): Promise<Address[]> {
    const { config, publicClient } = this.deps;
    const funded = new Set<Address>();
    // TODO(GK-740): This per-SIPA `to:` filter will hit provider query limits in prod. Instead watch all Transfer
    // events from all deposit tokens into a SQL table and join the SIPA table against it.
    // See https://linear.app/aztec-labs/issue/GK-740
    for (let lo = from; lo <= to; lo += config.logScanWindow) {
      const hi = lo + config.logScanWindow - 1n > to ? to : lo + config.logScanWindow - 1n;
      for (const token of config.depositTokens) {
        const logs = await publicClient.getContractEvents({
          address: token,
          abi: ERC20_ABI,
          eventName: 'Transfer',
          args: { to: sipas },
          fromBlock: lo,
          toBlock: hi,
        });
        for (const l of logs) {
          funded.add(l.args.to!.toLowerCase() as Address);
        }
      }
    }
    return [...funded];
  }

  start(): void {
    if (this.timer) {
      return;
    }
    const tick = async () => {
      if (this.running) {
        return;
      }
      this.running = true;
      try {
        await this.pollOnce();
      } catch (err) {
        this.deps.log.error(`watcher poll failed: ${(err as Error).message}`);
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => void tick(), this.deps.config.pollIntervalMs);
    void tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
