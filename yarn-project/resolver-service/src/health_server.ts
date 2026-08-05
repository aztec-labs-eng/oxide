import { createLogger } from '@aztec/foundation/log';

import { type Server, createServer } from 'node:http';

export type RunningHealthServer = {
  server: Server;
  port: number;
  close: () => Promise<void>;
};

/** `/health`-only listener for watcher mode, which runs no gateway but is health-gated by the host staging. */
export async function startHealthServer(host: string, port: number): Promise<RunningHealthServer> {
  const log = createLogger('oxide:resolver:health');
  const server = createServer((req, res) => {
    const status = req.method === 'GET' && req.url === '/health' ? 200 : 404;
    const body = Buffer.from(JSON.stringify(status === 200 ? { status: 'ok' } : { message: 'not found' }), 'utf8');
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.setHeader('content-length', String(body.length));
    res.end(body);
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
