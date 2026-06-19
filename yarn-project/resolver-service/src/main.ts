import { createLogger } from '@aztec/foundation/log';

import { ResolutionPublisher } from './resolution_publisher.js';
import { loadConfig } from './config.js';
import { startGateway } from './gateway.js';
import { PublishWorker } from './publish_worker.js';
import { RateLimiter } from './rate_limiter.js';
import { SipaWatcher, createWatcher } from './sipa_watcher.js';
import { ResolverStore } from './resolver_store.js';

const log = createLogger('oxide:resolver');

async function main(): Promise<void> {
  const config = loadConfig();
  const store = await ResolverStore.open(config.dataDir);
  const rateLimiter = new RateLimiter(config.requestsPerHour);

  const gateway = await startGateway(config, store, rateLimiter);

  const watcher: SipaWatcher = createWatcher(config, store);
  watcher.start();

  let publishWorker: PublishWorker | undefined;
  if (config.publisher) {
    publishWorker = new PublishWorker(store, new ResolutionPublisher(config.publisher), config.pollIntervalMs);
    publishWorker.start();
    log.info('publish worker started');
  } else {
    log.info('OXIDE_RESOLVER_AZTEC_NODE_URL unset — L2 publish worker disabled');
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info(`${signal} received, shutting down`);
    watcher.stop();
    publishWorker?.stop();
    await gateway.close();
    await store.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(err => {
  log.error(`fatal: ${(err as Error).stack ?? (err as Error).message}`);
  process.exit(1);
});
