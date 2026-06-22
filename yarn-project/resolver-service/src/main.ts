import { createLogger } from '@aztec/foundation/log';

import { loadConfig } from './config.js';
import { ResolverService } from './resolver_service.js';

const log = createLogger('oxide:resolver');

async function main(): Promise<void> {
  const service = await ResolverService.create(loadConfig());
  service.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info(`${signal} received, shutting down`);
    await service.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(err => {
  log.error(`fatal: ${(err as Error).stack ?? (err as Error).message}`);
  process.exit(1);
});
