import { type Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

export interface BlockStreamTicker {
  subscribe(sync: () => Promise<void>): () => Promise<void>;
}

/** One poll loop for a set of block streams. Each tick starts a sync on every subscriber that is not still busy
 * with its last one, so a slow subscriber never delays the others and never overlaps itself. Subscribers that
 * share one node client issue their identical reads in the same instant, so a coalescing client serves them from
 * one request. */
export class BlockStreamClock implements BlockStreamTicker {
  private readonly inFlight = new Map<() => Promise<void>, Promise<void>>();
  private readonly subscribers = new Set<() => Promise<void>>();
  private readonly loop: RunningPromise;

  constructor(
    intervalMs: number,
    private readonly log: Logger = createLogger('atlatl:block-stream-clock'),
  ) {
    this.loop = new RunningPromise(() => this.tick(), log, intervalMs);
  }

  subscribe(sync: () => Promise<void>): () => Promise<void> {
    this.subscribers.add(sync);
    if (!this.loop.isRunning()) {
      this.loop.start();
    }
    return async () => {
      this.subscribers.delete(sync);
      await this.inFlight.get(sync);
    };
  }

  async stop(): Promise<void> {
    await this.loop.stop();
    await Promise.all(this.inFlight.values());
  }

  private tick(): Promise<void> {
    for (const sync of this.subscribers) {
      if (this.inFlight.has(sync)) {
        continue;
      }
      const run = sync()
        .catch(error => this.log.error('Block stream sync failed', error))
        .finally(() => this.inFlight.delete(sync));
      this.inFlight.set(sync, run);
    }
    return Promise.resolve();
  }
}
