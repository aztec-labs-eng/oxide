import { createLogger } from '@aztec/foundation/log';

import express, { type Express, json } from 'express';
import type { Server } from 'node:http';

import type { AccountServiceTelemetry } from './account_service_telemetry.js';
import { optionalEnv } from './env.js';
import { errorHandler, meterRequests } from './http.js';
import type { SubService } from './sub_service.js';

const log = createLogger('oxide:account-service:server');

export type ServerConfig = { httpHost: string; httpPort: number };

export function loadServerConfig(): ServerConfig {
  return {
    httpHost: optionalEnv('OXIDE_ACCOUNT_HTTP_HOST') ?? '127.0.0.1',
    httpPort: parseInt(optionalEnv('OXIDE_ACCOUNT_HTTP_PORT') ?? '8082', 10),
  };
}

/** Mounts each sub-service under `/{name}` and meters the requests that reach one of their operations. */
export function createApp(services: SubService[], telemetry: AccountServiceTelemetry): Express {
  const app = express();

  app.use(meterRequests(telemetry));
  app.use(json({ limit: '256kb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  for (const service of services) {
    app.use(`/${service.name}`, service.getRouter());
  }
  app.use(errorHandler);

  return app;
}

export type RunningServer = {
  server: Server;
  port: number;
  close: () => Promise<void>;
};

export async function startServer(
  services: SubService[],
  config: ServerConfig,
  telemetry: AccountServiceTelemetry,
): Promise<RunningServer> {
  const app = createApp(services, telemetry);
  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(config.httpPort, config.httpHost, () => resolve(s));
    s.once('error', reject);
  });
  // Bound how long a client may take to send headers/body, so a slow or stalled sender can't hold a socket open.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.httpPort;
  log.info(`account service listening on http://${config.httpHost}:${port} (${services.map(s => s.name).join(', ')})`);

  return {
    server,
    port,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}
