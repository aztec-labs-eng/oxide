import { createLogger } from '@aztec/foundation/log';
import type { TxHash } from '@aztec/stdlib/tx';

import type { PublicClient } from 'viem';

import { SECONDS_PER_DAY, dayFromTimestamp } from './day.js';
import type { ResolverStore } from './resolver_store.js';

const DAY_MS = Number(SECONDS_PER_DAY) * 1000;

/** Once per day drops stale nonce counters, expired never-funded resolutions, and finalized-published resolutions. */
export class Pruner {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly store: ResolverStore,
    private readonly publicClient: PublicClient,
    private readonly log: ReturnType<typeof createLogger>,
    /** Resolves true once an L2 publish tx is finalized. */
    private readonly isFinalized: (txHash: TxHash) => Promise<boolean>,
  ) {}

  async pruneOnce(): Promise<void> {
    const { timestamp } = await this.publicClient.getBlock();
    const day = dayFromTimestamp(timestamp);

    // We prune no-longer relevant noces
    const nonces = await this.store.pruneNonces(day);

    // We get publish txs and check which became finalized
    const publishTxs = await this.store.getPublishTxs();
    const finalizedTxs = (
      await Promise.all(publishTxs.map(async tx => ((await this.isFinalized(tx)) ? tx : undefined)))
    ).filter((tx): tx is TxHash => tx !== undefined);

    // Now we drop the SIPAs whose publish txs got finalized and the SIPAs that didn't get funded within an expiration
    // window
    const resolutions = (await this.store.pruneFinalized(finalizedTxs)) + (await this.store.pruneExpired(day));
    if (nonces > 0 || resolutions > 0) {
      this.log.info(`pruned ${nonces} nonce counters and ${resolutions} resolutions`);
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
        this.log.error(`prune failed: ${(err as Error).message}`);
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
