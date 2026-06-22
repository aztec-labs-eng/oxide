import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { createLogger } from '@aztec/foundation/log';
import { TxHash, TxStatus } from '@aztec/stdlib/tx';

import { type Hex, type PublicClient, createPublicClient, http } from 'viem';

import type { ResolverConfig } from './config.js';
import { SECONDS_PER_DAY, dayFromTimestamp } from './day.js';
import type { ResolverStore } from './resolver_store.js';

const DAY_MS = Number(SECONDS_PER_DAY) * 1000;

export type PrunerDeps = {
  store: ResolverStore;
  publicClient: PublicClient;
  log: ReturnType<typeof createLogger>;
  /** Resolves true once an L2 publish tx is finalized. */
  isFinalized: (txHash: Hex) => Promise<boolean>;
};

/** Once per day drops stale nonce counters, expired never-funded resolutions, and finalized-published resolutions. */
export class Pruner {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly deps: PrunerDeps) {}

  async pruneOnce(): Promise<void> {
    const { store, log } = this.deps;
    const head = await this.deps.publicClient.getBlockNumber();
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
        await this.pruneOnce();
      } catch (err) {
        this.deps.log.error(`prune failed: ${(err as Error).message}`);
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => void tick(), DAY_MS);
    void tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

export function createPruner(config: ResolverConfig, store: ResolverStore): Pruner {
  const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });
  const node = createAztecNodeClient(config.publisher.aztecNodeUrl);
  return new Pruner({
    store,
    publicClient,
    log: createLogger('oxide:resolver:pruner'),
    isFinalized: txHash => node.getTxReceipt(TxHash.fromString(txHash)).then(r => r.status === TxStatus.FINALIZED),
  });
}
