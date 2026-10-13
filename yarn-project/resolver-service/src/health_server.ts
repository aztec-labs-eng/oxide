import { createLogger } from '@aztec-labs/foundation/log';

import { type Server, createServer } from 'node:http';

import { sendJson } from './send_json.js';

export type RunningHealthServer = {
  server: Server;
  port: number;
  close: () => Promise<void>;
};

/** `/health`-only listener for watcher mode, which runs no gateway but is health-gated by the host staging. */
export async function startHealthServer(
  host: string,
  port: number,
  isReady: () => Promise<boolean>,
): Promise<RunningHealthServer> {
  const log = createLogger('oxide:resolver:health');
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method !== 'GET' || req.url !== '/health') {
        sendJson(res, 404, { message: 'not found' });
        return;
      }
      if (await isReady()) {
        sendJson(res, 200, { status: 'ok' });
        return;
      }
      // The host's probe only sees the 503; the reason is in this log.
      log.warn('health check reported unavailable: the watcher is not ready');
      sendJson(res, 503, { status: 'unavailable' });
    })().catch(err => {
      log.error(`health check failed: ${(err as Error).message}`);
      if (!res.headersSent) {
        sendJson(res, 503, { status: 'unavailable' });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  log.info(`health server listening on http://${host}:${boundPort}`);

  return {
    server,
    port: boundPort,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}
