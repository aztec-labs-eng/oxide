import { createLogger } from '@aztec/foundation/log';

import { type Address, type PublicClient, parseAbi } from 'viem';

import type { ResolverConfig } from './config.js';
import type { ResolutionPublisher } from './resolution_publisher.js';
import type { ResolverStore } from './resolver_store.js';

const ERC20_ABI = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)']);

/**
 * Ethereum finalizes 2 epochs (64 slots) behind the chain tip; nothing shallower is reorg-safe, so on a detected reorg
 * we rewind this far to rescan the unfinalized range.
 */
const MAX_REORG_DEPTH = 64n;

export type WatcherDeps = {
  config: ResolverConfig;
  store: ResolverStore;
  publicClient: PublicClient;
  publisher: ResolutionPublisher;
  log: ReturnType<typeof createLogger>;
};

/** Polls L1 for deposit-token transfers into unfunded SIPAs, flips them to funded, then publishes them to L2. */
export class SIPAWatcher {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly deps: WatcherDeps) {}

  /**
   * Mark every unfunded SIPA that received a deposit as funded and publish the corresponding resolutions to L2.
   */
  async pollOnce(): Promise<void> {
    const { store, publicClient, log } = this.deps;

    const { number: chainTip, hash: chainTipHash } = await publicClient.getBlock();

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
    await this.#publishFunded();
  }

  /** Detects reorgs and return a new safe block to scan from. */
  async #handleReorgGetScanFrom(chainTip: bigint): Promise<bigint> {
    const { store, publicClient, log } = this.deps;
    const { block: lastScannedBlock, hash: lastScannedHash } = await store.getLastScannedBlock();
    if (lastScannedBlock === 0n) {
      return 0n;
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

  /** Publishes every funded-but-unpublished resolution to L2; failures wait for the next poll to retry. */
  async #publishFunded(): Promise<void> {
    const { store, publisher, log } = this.deps;
    // TODO(benesjan): Shall we try to `BatchCall` these?
    for (const record of await store.getFundedResolutions()) {
      try {
        const publishTxHash = await publisher.publish(record);
        await store.flipToPublished(record.sipa, publishTxHash);
      } catch (err) {
        log.error(`publish failed for sipa ${record.sipa}, will retry: ${(err as Error).message}`);
      }
    }
  }

  /** Returns the SIPAs that received a deposit-token Transfer in [from, to], scanned in windowed chunks. */
  async #scanTransfers(sipas: Address[], from: bigint, to: bigint): Promise<Address[]> {
    const { config, publicClient } = this.deps;
    const funded = new Set<Address>();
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
