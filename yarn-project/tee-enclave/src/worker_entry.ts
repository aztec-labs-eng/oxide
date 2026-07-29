import { BackendType, Barretenberg, BarretenbergSync } from '@aztec/bb.js';

import { type MessagePort, parentPort, workerData } from 'node:worker_threads';

import { EnclaveSession, processFrame } from './rpc.js';
import { type EnclaveWorkerData, fromWorkerData } from './worker_data.js';
import type { WorkerPoolMessage, WorkerRequest } from './worker_pool.js';

async function main(port: MessagePort): Promise<void> {
  await Barretenberg.initSingleton({ backend: BackendType.Wasm, threads: 1, /* no outbound network */ srsSize: 1 });
  await BarretenbergSync.initSingleton({ backend: BackendType.Wasm });

  const { material, portalContext } = fromWorkerData(workerData as EnclaveWorkerData);
  const session = EnclaveSession.fromKeyMaterial(material, portalContext);

  port.on('message', (msg: WorkerRequest) => {
    // processFrame never throws; every request gets exactly one response message.
    void processFrame(session, Buffer.from(msg.payload)).then(response =>
      port.postMessage({ kind: 'response', id: msg.id, response } satisfies WorkerPoolMessage),
    );
  });
  port.postMessage({ kind: 'ready' });
}

if (!parentPort) {
  throw new Error('worker_entry must run inside a worker thread');
}
main(parentPort).catch(err => {
  console.error('[oxide-tee enclave] worker boot failed:', err);
  process.exit(1);
});
