import { createLogger } from '@aztec/foundation/log';

import { loadServerConfig, startServer } from './server.js';
import { BundlerService, loadBundlerConfig } from './services/bundler/index.js';
import { DomainSignerService, loadDomainConfig } from './services/domain/index.js';
import { PaymasterService, loadPaymasterConfig } from './services/paymaster/index.js';
import type { SubService } from './subservice.js';

const log = createLogger('oxide:account-service');

async function main(): Promise<void> {
  // The set of sub-services to expose. Add or remove entries here; the server mounts whatever it's handed.
  const services: SubService[] = [
    BundlerService.create(loadBundlerConfig()),
    PaymasterService.create(loadPaymasterConfig()),
    DomainSignerService.create(loadDomainConfig()),
  ];
  const server = await startServer(services, loadServerConfig());

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info(`${signal} received, shutting down`);
    await server.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(err => {
  log.error(`fatal: ${(err as Error).stack ?? (err as Error).message}`);
  process.exit(1);
});
