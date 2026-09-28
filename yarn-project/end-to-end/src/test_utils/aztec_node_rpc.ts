import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec/foundation/json-rpc/server';
import { AztecNodeApiSchema } from '@aztec/stdlib/interfaces/client';

import http from 'http';

import type { RollupSetup } from './rollup/rollup_setup.js';

export interface AztecNodeRpcServer {
  url: string;
  server: http.Server & { port: number };
}

/** Expose the in-process e2e Aztec node through the same namespaced JSON-RPC API used by node clients. */
export async function startAztecNodeRpcServer(rollupSetup: RollupSetup): Promise<AztecNodeRpcServer> {
  const rpcServer = createNamespacedSafeJsonRpcServer(
    // `createAztecNodeClient` namespaces its methods under `aztec`.
    { aztec: [rollupSetup.context.aztecNode, AztecNodeApiSchema] },
    { maxBodySizeBytes: '50mb' },
  );
  const server = await startHttpRpcServer(rpcServer, { host: '127.0.0.1', port: 0 });
  return { server, url: `http://127.0.0.1:${server.port}` };
}

export async function stopAztecNodeRpcServer(rpcServer: AztecNodeRpcServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    rpcServer.server.close((err?: Error) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}
