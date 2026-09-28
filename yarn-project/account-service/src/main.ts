import { createLogger } from '@aztec/foundation/log';

import { initTelemetry } from '@oxide/telemetry';

import { AccountServiceTelemetry } from './account_service_telemetry.js';
import { loadServerConfig, startServer } from './server.js';
import { createBundlerService } from './services/bundler/index.js';
import { DomainSignerService, loadDomainConfig } from './services/domain/index.js';
import { createPaymasterService } from './services/paymaster/index.js';
import type { SubService } from './sub_service.js';

const log = createLogger('oxide:account-service');

/** Shutdown waits at most this long for the last metrics export, so a stalled exporter cannot block the stop. */
const TELEMETRY_STOP_MS = 5_000;

async function main(): Promise<void> {
  // The set of sub-services to expose. Add or remove entries here; the server mounts whatever it's handed.
  const services: SubService[] = [
    createBundlerService(),
    createPaymasterService(),
    DomainSignerService.create(loadDomainConfig()),
  ];
  // The deploy sets the OTLP endpoint through the standard OTel env vars; without one, every metric is a no-op.
  const telemetry = await initTelemetry({ serviceName: 'oxide-account-service' });
  const server = await startServer(services, loadServerConfig(), new AccountServiceTelemetry(telemetry));

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info(`${signal} received, shutting down`);
    await server.close();
    await Promise.race([
      telemetry.stop(),
      new Promise<void>(resolve => setTimeout(resolve, TELEMETRY_STOP_MS).unref()),
    ]);
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(err => {
  log.error(`fatal: ${(err as Error).stack ?? (err as Error).message}`);
  process.exit(1);
});
