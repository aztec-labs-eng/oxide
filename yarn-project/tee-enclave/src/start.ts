// Enclave-runtime entry point. `main.ts` wires `NsmAttestationProvider` and calls `startEnclave(provider)`.
// Test only: this line changes the enclave PCR0 to exercise the Enclave PCR0 gate. Do not merge.
import type { AttestationProvider } from '@oxide/oxide-lib-tee/attestation_provider.js';

import { availableParallelism } from 'node:os';

import { closeRpcServer, startRpcServer } from './rpc.js';
import { SignatureBudget } from './signature_budget.js';
import { createEnclaveKeyMaterial, toWorkerData } from './worker_data.js';
import { WorkerPool } from './worker_pool.js';

const LISTEN_PORT = parseInt(process.env.OXIDE_TEE_LISTEN_PORT ?? '5001', 10);

/** A running enclave runtime: its request dispatch, and its shutdown. */
export interface StartedEnclave {
  dispatch(payload: Buffer): Promise<string>;
  stop(): Promise<void>;
}

/**
 * Boot the enclave runtime: generate ephemeral keys, fetch the boot attestation, spawn the request worker pool, and
 * start the TCP RPC server on loopback. `listen: false` skips the server, for a host that dispatches frames in
 * process (an E2E world's mock enclave).
 */
export async function startEnclave(
  attestationProvider: AttestationProvider,
  opts: { listen?: boolean } = {},
): Promise<StartedEnclave> {
  const material = await createEnclaveKeyMaterial(attestationProvider);
  const { userData } = material.attestation;
  console.log(
    `[oxide-tee enclave] generated keys ` +
      `secp256k1Pub=(${userData.publicKeyX.toString()}, ${userData.publicKeyY.toString()})`,
  );

  const budget = SignatureBudget.create();
  console.log(`[oxide-tee enclave] signature budget: ${budget.effectiveLimit}`);

  const workerCount = Number(process.env.OXIDE_TEE_WORKERS ?? 0) || availableParallelism();
  const pool = new WorkerPool(workerCount, toWorkerData(material, budget));
  await pool.start();
  console.log(`[oxide-tee enclave] ${workerCount} request workers ready`);
  const dispatch = (payload: Buffer) => pool.dispatch(payload);
  if (opts.listen === false) {
    return { dispatch, stop: () => pool.close() };
  }

  const server = startRpcServer(
    payload => pool.dispatch(payload),
    { host: '127.0.0.1', port: LISTEN_PORT },
    err => console.error('[oxide-tee enclave] socket error:', err),
  );
  server.on('listening', () => {
    console.log(`[oxide-tee enclave] listening on 127.0.0.1:${LISTEN_PORT}`);
  });
  server.on('error', err => {
    console.error('[oxide-tee enclave] server error:', err);
    process.exit(1);
  });
  return {
    dispatch,
    stop: async () => {
      await closeRpcServer(server);
      await pool.close();
    },
  };
}
