import { createLogger } from '@aztec/foundation/log';

import { type Address, type PublicClient, createPublicClient, http, parseAbi } from 'viem';

import type { ResolverConfig } from './config.js';
import type { ResolverStore } from './resolver_store.js';

const ERC20_ABI = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)']);

export type WatcherDeps = {
  config: ResolverConfig;
  store: ResolverStore;
  publicClient: PublicClient;
  log: ReturnType<typeof createLogger>;
};

/** Polls L1 for deposit-token transfers into unfunded SIPAs and flips them to funded. */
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
        }
      }
    }

    await store.setLastScannedBlock(head);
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
  return new SIPAWatcher({
    config,
    store,
    publicClient,
    log: createLogger('oxide:resolver:watcher'),
  });
}
