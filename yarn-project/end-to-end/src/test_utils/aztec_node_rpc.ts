import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec/foundation/json-rpc/server';
import { AztecNodeApiSchema } from '@aztec/stdlib/interfaces/client';
import { type ProverNodeApi, ProverNodeApiSchema } from '@aztec/stdlib/interfaces/server';

import http from 'http';

import type { RollupSetup } from './rollup/rollup_setup.js';

export interface AztecNodeRpcServer {
  url: string;
  server: http.Server & { port: number };
}

/**
 * Expose the in-process e2e Aztec node through the same namespaced JSON-RPC API used by node clients. With
 * `serveProverNode`, the same URL also serves the prover node under its `prover` namespace, as a hosted prover does.
 */
export async function startAztecNodeRpcServer(
  rollupSetup: RollupSetup,
  opts: { serveProverNode?: boolean } = {},
): Promise<AztecNodeRpcServer> {
  const proverNode = rollupSetup.context.proverNode?.getProverNode();
  if (opts.serveProverNode && !proverNode) {
    throw new Error("Serving the prover node needs a RollupSetup created with `mode: 'prover'`");
  }
  const rpcServer = createNamespacedSafeJsonRpcServer(
    {
      // `createAztecNodeClient` namespaces its methods under `aztec`.
      aztec: [rollupSetup.context.aztecNode, AztecNodeApiSchema],
      ...(opts.serveProverNode ? { prover: [proverNode as unknown as ProverNodeApi, ProverNodeApiSchema] } : {}),
    },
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
