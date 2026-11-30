import {
  type SafeJsonRpcServerOptions,
  createNamespacedSafeJsonRpcServer,
  startHttpRpcServer,
} from '@aztec-labs/foundation/json-rpc/server';
import type { ApiSchemaFor } from '@aztec-labs/foundation/schemas';
import { AztecNodeApiSchema } from '@aztec-labs/stdlib/interfaces/client';

import type http from 'http';

import type { SnapshotService } from './snapshot_service.js';

/**
 * The JSON-RPC schema of exactly the methods a snapshot serves, taken from the node's own schema so the wire format
 * is the node's. Anything outside it answers "method not found" rather than failing inside a handler that has no
 * data to work with.
 */
export const SnapshotServiceApiSchema: ApiSchemaFor<SnapshotService> = {
  getNodeInfo: AztecNodeApiSchema.getNodeInfo,
  getL1ContractAddresses: AztecNodeApiSchema.getL1ContractAddresses,
  getChainTips: AztecNodeApiSchema.getChainTips,
  getCurrentMinFees: AztecNodeApiSchema.getCurrentMinFees,
  getContract: AztecNodeApiSchema.getContract,
  getContractClass: AztecNodeApiSchema.getContractClass,
  getPublicStorageAt: AztecNodeApiSchema.getPublicStorageAt,
  getNullifierMembershipWitness: AztecNodeApiSchema.getNullifierMembershipWitness,
  getPublicLogsByTags: AztecNodeApiSchema.getPublicLogsByTags,

  getBlock: AztecNodeApiSchema.getBlock,
  getBlocks: AztecNodeApiSchema.getBlocks,
  getBlockData: AztecNodeApiSchema.getBlockData,
  getBlockNumber: AztecNodeApiSchema.getBlockNumber,
  getCheckpointsData: AztecNodeApiSchema.getCheckpointsData,
  getTxEffect: AztecNodeApiSchema.getTxEffect,
  getTxReceipt: AztecNodeApiSchema.getTxReceipt,
  getPrivateLogsByTags: AztecNodeApiSchema.getPrivateLogsByTags,
  getBlockHashMembershipWitness: AztecNodeApiSchema.getBlockHashMembershipWitness,
  getBlockHashMembershipWitnessAtArchive: AztecNodeApiSchema.getBlockHashMembershipWitnessAtArchive,
  getPublicDataWitness: AztecNodeApiSchema.getPublicDataWitness,
  getL2ToL1Messages: AztecNodeApiSchema.getL2ToL1Messages,
  getL2ToL1MembershipWitness: AztecNodeApiSchema.getL2ToL1MembershipWitness,
  getL1ToL2MessageIndex: AztecNodeApiSchema.getL1ToL2MessageIndex,
  getL1ToL2MessageMembershipWitness: AztecNodeApiSchema.getL1ToL2MessageMembershipWitness,
  getNoteHashMembershipWitness: AztecNodeApiSchema.getNoteHashMembershipWitness,
  getLowNullifierMembershipWitness: AztecNodeApiSchema.getLowNullifierMembershipWitness,
  findLeavesIndexes: AztecNodeApiSchema.findLeavesIndexes,
};

export interface SnapshotServer {
  url: string;
  server: http.Server & { port: number };
  stop(): Promise<void>;
}

export interface SnapshotServerOptions {
  host?: string;
  /** Defaults to an ephemeral port. */
  port?: number;
  /** Blocks and bodies make for large responses. */
  maxBodySizeBytes?: string;
}

/**
 * Answers 404 to a request outside the routes the server has, before the body parser waits for the body. A CORS
 * preflight does not reach this guard: the foundation RPC server answers it first.
 */
const rejectUnknownRoutes: NonNullable<SafeJsonRpcServerOptions['middlewares']>[number] = (ctx, next) => {
  const served =
    ctx.path === '/' ? ctx.method === 'POST' : ctx.path === '/status' && ['GET', 'HEAD'].includes(ctx.method);
  if (served) {
    return next();
  }
  ctx.status = 404;
  // Without this header Node keeps the socket open until the unread body ends.
  ctx.set('Connection', 'close');
};

/**
 * Serves a snapshot over the node's own JSON-RPC API, so a client points at a snapshot url exactly as it points at a
 * node url. The methods are registered under the `aztec` namespace the node client calls.
 *
 * No CORS option is needed: the foundation RPC server answers every origin (`Access-Control-Allow-Origin: *`) and
 * handles the preflight, which is what a public, read-only, credential-free service wants.
 */
export async function startSnapshotServer(
  snapshot: SnapshotService,
  options: SnapshotServerOptions = {},
): Promise<SnapshotServer> {
  const host = options.host ?? '127.0.0.1';
  const rpcServer = createNamespacedSafeJsonRpcServer(
    { aztec: [snapshot, SnapshotServiceApiSchema] },
    { maxBodySizeBytes: options.maxBodySizeBytes ?? '50mb', middlewares: [rejectUnknownRoutes] },
  );
  const server = await startHttpRpcServer(rpcServer, { host, port: options.port ?? 0 });
  return {
    server,
    url: `http://${host}:${server.port}`,
    stop: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}
