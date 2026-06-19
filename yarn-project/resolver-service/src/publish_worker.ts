import { createLogger } from '@aztec/foundation/log';

import type { ResolutionPublisher } from './resolution_publisher.js';
import type { ResolverStore } from './resolver_store.js';

/** Drains funded-but-unpublished resolutions through a {@link ResolutionPublisher}, retrying failures. */
export class PublishWorker {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly store: ResolverStore,
    private readonly publisher: ResolutionPublisher,
    private readonly pollIntervalMs: number,
    private readonly log = createLogger('oxide:resolver:publish-worker'),
  ) {}

  async pollOnce(): Promise<void> {
    for (const record of await this.store.allResolutions()) {
      if (!record.funded || record.published) {
        continue;
      }
      try {
        await this.publisher.publish(record);
        await this.store.putResolution({ ...record, published: true });
      } catch (err) {
        // Leave unpublished so the next poll retries.
        this.log.error(`publish failed for sipa ${record.sipaAddress}, will retry: ${(err as Error).message}`);
      }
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
        await this.pollOnce();
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => void tick(), this.pollIntervalMs);
    void tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
