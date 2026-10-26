import {
  createNamespacedSafeJsonRpcServer,
  getApiKeyAuthMiddleware,
  sha256Hash,
  startHttpRpcServer,
} from '@aztec-labs/foundation/json-rpc/server';
import { AztecNodeApiSchema } from '@aztec-labs/stdlib/interfaces/client';
import { type ProverNodeApi, ProverNodeApiSchema } from '@aztec-labs/stdlib/interfaces/server';

import http from 'http';

import type { RollupSetup } from './rollup/rollup_setup.js';

export interface AztecNodeRpcServer {
  url: string;
  server: http.Server & { port: number };
}

/** Expose the in-process e2e Aztec node through the same namespaced JSON-RPC API used by node clients. */
export async function startAztecNodeRpcServer(rollupSetup: RollupSetup): Promise<AztecNodeRpcServer> {
  const rpcServer = createNamespacedSafeJsonRpcServer(
    {
      // `createAztecNodeClient` namespaces its methods under `aztec`.
      aztec: [rollupSetup.context.aztecNode, AztecNodeApiSchema],
    },
    { maxBodySizeBytes: '50mb' },
  );
  const server = await startHttpRpcServer(rpcServer, { host: '127.0.0.1', port: 0 });
  return { server, url: `http://127.0.0.1:${server.port}` };
}

/**
 * Expose the in-process e2e prover node under its `prover` namespace on a separate admin server. Like the admin server
 * of `aztec start`, it refuses a request that does not send `apiKey`.
 */
export async function startProverNodeAdminRpcServer(
  rollupSetup: RollupSetup,
  apiKey: string,
): Promise<AztecNodeRpcServer> {
  const proverNode = rollupSetup.context.proverNode?.getProverNode();
  if (!proverNode) {
    throw new Error("Serving the prover node needs a RollupSetup created with `mode: 'prover'`");
  }
  const rpcServer = createNamespacedSafeJsonRpcServer(
    { prover: [proverNode as unknown as ProverNodeApi, ProverNodeApiSchema] },
    { middlewares: [getApiKeyAuthMiddleware(sha256Hash(apiKey))] },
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
