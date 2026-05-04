import { LocalTeeSigner } from '@oxide/tee/signer.js';
import {
  type BridgeContext,
  type ExitFinalizationInput,
  type ForcedExitFinalizationInput,
  type TokenOperation,
} from '@oxide/tee/types.js';

import * as net from 'node:net';

import { type AttestationProvider, buildAttestationUserData } from './attestation.js';
import {
  type AttestationData,
  type RpcMethod,
  decodeRequest,
  encodeErrorResponse,
  encodeOkResponse,
  parseParams,
} from './codec.js';
import { FrameReader, frame } from './framing.js';

export interface EnclaveDispatcher {
  handle(method: RpcMethod, params: unknown): Promise<unknown>;
}

/**
 * In-memory state of an enclave instance: ephemeral signer + boot attestation.
 *
 * The bridge context is supplied to `create()` at boot from process env vars baked into the EIF
 * at build time, so it ends up inside PCR0. There is no `init` RPC; clients only see
 * `getAttestation` + the four `sign*` methods.
 */
export class EnclaveSession implements EnclaveDispatcher {
  private constructor(
    private readonly signer: LocalTeeSigner,
    private readonly attestation: AttestationData,
  ) {}

  static async create(bridgeContext: BridgeContext, attestationProvider: AttestationProvider): Promise<EnclaveSession> {
    const signer = await LocalTeeSigner.random(bridgeContext);
    const userData = buildAttestationUserData(signer.publicKey, signer.ethAddress, bridgeContext);
    const attestation = await attestationProvider.attest(userData);
    return new EnclaveSession(signer, {
      attestation,
      publicKeyX: signer.publicKey.x,
      publicKeyY: signer.publicKey.y,
      ethAddress: signer.ethAddress,
    });
  }

  /** Public surface for boot-time logging — full doc is exposed via the RPC. */
  get bootAttestation(): AttestationData {
    return this.attestation;
  }

  async handle(method: RpcMethod, rawParams: unknown): Promise<unknown> {
    const params = await parseParams(method, rawParams);
    switch (method) {
      case 'getAttestation':
        return this.attestation;
      case 'signTokenOperation': {
        const { operation, mintBypass } = params as { operation: TokenOperation; mintBypass: boolean };
        return await this.signer.signTokenOperation(operation, mintBypass);
      }
      case 'signExitFinalization':
        return await this.signer.signExitFinalization(params as ExitFinalizationInput);
      case 'signFrozenExitFinalization':
        return await this.signer.signFrozenExitFinalization(params as ExitFinalizationInput);
      case 'signForcedExitFinalization':
        return await this.signer.signForcedExitFinalization(params as ForcedExitFinalizationInput);
    }
  }
}

/**
 * Bind a framed-RPC server to a socket. Every connection carries one request frame, gets one
 * response frame, then closes — matches the round-trip pattern in `RemoteTeeSigner`.
 */
export function startRpcServer(
  dispatcher: EnclaveDispatcher,
  listen: net.ListenOptions,
  onError?: (err: unknown) => void,
): net.Server {
  const server = net.createServer(socket => {
    const reader = new FrameReader();
    let handled = false;

    socket.on('data', (chunk: Buffer) => {
      if (handled) {
        return;
      }
      let frames: Buffer[];
      try {
        frames = reader.push(chunk);
      } catch (err) {
        sendErrorAndClose(socket, err);
        handled = true;
        return;
      }
      if (frames.length === 0) {
        return;
      }
      handled = true;
      void handleFrame(socket, dispatcher, frames[0]);
    });

    socket.on('error', err => {
      if (onError) {
        onError(err);
      }
    });
  });
  server.listen(listen);
  return server;
}

async function handleFrame(socket: net.Socket, dispatcher: EnclaveDispatcher, payload: Buffer): Promise<void> {
  let response: string;
  try {
    const req = await decodeRequest(payload.toString('utf8'));
    const result = await dispatcher.handle(req.method, req.params);
    response = encodeOkResponse(result);
  } catch (err) {
    response = encodeErrorResponse(err);
  }
  socket.write(frame(response));
  socket.end();
}

function sendErrorAndClose(socket: net.Socket, err: unknown): void {
  try {
    socket.write(frame(encodeErrorResponse(err)));
  } finally {
    socket.end();
  }
}
