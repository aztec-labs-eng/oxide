import { createLogger } from '@aztec/foundation/log';

import { loadAwsSecrets } from './aws_secrets.js';
import { loadConfig } from './config.js';

const log = createLogger('oxide:resolver');

type Stoppable = { stop: () => Promise<void> };

async function start(): Promise<Stoppable> {
  await loadAwsSecrets();
  const config = loadConfig();
  if (config.mode === 'gateway') {
    const { runGateway } = await import('./gateway_runner.js');
    return runGateway(config);
  }
  const { ResolverService } = await import('./resolver_service.js');
  const service = await ResolverService.create(config);
  service.start();
  return service;
}

async function main(): Promise<void> {
  const service = await start();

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
