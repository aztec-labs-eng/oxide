import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { createLogger } from '@aztec/foundation/log';
import { TxHash, TxStatus } from '@aztec/stdlib/tx';

import { type Address, type Hex, type PublicClient, createPublicClient, http, parseAbi } from 'viem';

import type { ResolverConfig } from './config.js';
import { dayFromTimestamp } from './day.js';
import type { ResolverStore } from './resolver_store.js';

const ERC20_ABI = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)']);

export type WatcherDeps = {
  config: ResolverConfig;
  store: ResolverStore;
  publicClient: PublicClient;
  log: ReturnType<typeof createLogger>;
  /** Resolves true once an L2 publish tx is finalized. */
  isFinalized: (txHash: Hex) => Promise<boolean>;
};

/** Polls L1 for deposit-token transfers into unfunded SIPAs, flips them to funded, and prunes dead records once a
 *  new deposit lands. */
export class SIPAWatcher {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly deps: WatcherDeps) {}

  /**
   * Flips every unfunded resolution that received a deposit-token Transfer since the last scanned block, then advances
   * it.
   */
  async pollOnce(): Promise<void> {
    const { store, log } = this.deps;
    const head = await this.deps.publicClient.getBlockNumber();
    const unfunded = await store.getUnfundedSIPAs();

    if (unfunded.length > 0) {
      const from = ((await store.getLastScannedBlock()) ?? head) + 1n;
      if (from <= head) {
        const funded = await this.#scanTransfers(unfunded, from, head);
        if (funded.length > 0) {
          await store.flipToFunded(funded);
          funded.forEach(sipa => log.info(`sipa ${sipa} funded`));

          // TODO(benesjan): This is heavy, make it run not on every poll
          await this.#prune(head);
        }
      }
    }

    await store.setLastScannedBlock(head);
  }

  /** Drops records for nonces from previous days and published SIPAs. */
  async #prune(head: bigint): Promise<void> {
    const { store, log } = this.deps;
    const { timestamp } = await this.deps.publicClient.getBlock({ blockNumber: head });
    const pending = await store.getNotFinalizedTxs();
    const finalizedTxs = (
      await Promise.all(pending.map(async tx => ((await this.deps.isFinalized(tx)) ? tx : undefined)))
    ).filter((tx): tx is Hex => tx !== undefined);

    const day = dayFromTimestamp(timestamp);
    const nonces = await store.pruneNonces(day);
    const resolutions = (await store.pruneFinalized(finalizedTxs)) + (await store.pruneExpired(day));
    if (nonces > 0 || resolutions > 0) {
      log.info(`pruned ${nonces} nonce counters and ${resolutions} resolutions`);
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

export function createWatcher(config: ResolverConfig, store: ResolverStore): SIPAWatcher {
  const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });
  const node = createAztecNodeClient(config.publisher.aztecNodeUrl);
  return new SIPAWatcher({
    config,
    store,
    publicClient,
    log: createLogger('oxide:resolver:watcher'),
    isFinalized: txHash => node.getTxReceipt(TxHash.fromString(txHash)).then(r => r.status === TxStatus.FINALIZED),
  });
}
