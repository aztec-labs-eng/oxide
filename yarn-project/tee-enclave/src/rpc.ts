import { Buffer32 } from '@aztec/foundation/buffer';

import type { AttestationProvider } from '@oxide/oxide-lib/attestation.js';
import {
  type RpcMethod,
  decodeRequest,
  encodeEncryptedResponse,
  encodeErrorResponse,
  encodeOkResponse,
  parseParams,
} from '@oxide/oxide-lib/codec.js';
import { type EnclaveEncryptionKeypair, generateEncryptionKeypair, openRequest } from '@oxide/oxide-lib/encryption.js';
import { FrameReader, frame } from '@oxide/oxide-lib/framing.js';
import type {
  BridgeContext,
  ExitFinalizationInput,
  FrozenMessageEscapeDoorFinalizationInput,
  FrozenNotesEscapeDoorFinalizationInput,
  TokenOperation,
  UnprocessedMessageEscapeDoorFinalizationInput,
} from '@oxide/oxide-lib/types.js';
import type { AttestationData } from '@oxide/tee-attestation/attestation_data.js';
import { computeAttestationUserData } from '@oxide/tee-attestation/user_data.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import * as net from 'node:net';

export interface EnclaveDispatcher {
  handle(method: RpcMethod, params: unknown): Promise<unknown>;
  isPlaintextAllowed(method: RpcMethod): boolean;
  openEncryptedPayload(payload: Buffer): Promise<{
    innerPlaintext: Buffer;
    sealResponse: (innerPlaintext: Buffer) => Promise<Buffer>;
  }>;
}

/**
 * In-memory state of an enclave instance: ephemeral signer + boot attestation.
 *
 * The bridge context is supplied to `create()` at boot from process env vars baked into the EIF
 * at build time, so it ends up inside PCR0. There is no `init` RPC; clients only see
 * `getAttestation` + the four `sign*` methods.
 */
/**
 * Methods clients are allowed to call without encryption. Currently only the bootstrap RPC —
 * everything else carries private payloads and must be tunneled through HPKE.
 */
const PLAINTEXT_METHODS: ReadonlySet<RpcMethod> = new Set(['getAttestation']);

export class EnclaveSession implements EnclaveDispatcher {
  private constructor(
    private readonly signer: LocalTeeSigner,
    private readonly encryptionKeypair: EnclaveEncryptionKeypair,
    private readonly attestation: AttestationData,
  ) {}

  static async create(bridgeContext: BridgeContext, attestationProvider: AttestationProvider): Promise<EnclaveSession> {
    const signer = LocalTeeSigner.random(bridgeContext);
    const encryptionKeypair = await generateEncryptionKeypair();
    const userData = {
      publicKeyX: signer.publicKey.x,
      publicKeyY: signer.publicKey.y,
      encryptionPublicKey: Buffer32.fromBuffer(encryptionKeypair.publicKey),
    };
    const attestationUserData = computeAttestationUserData(userData);
    const attestation = await attestationProvider.attest(attestationUserData);
    return new EnclaveSession(signer, encryptionKeypair, {
      attestation,
      userData,
    });
  }

  /** Public surface for boot-time logging — full doc is exposed via the RPC. */
  get bootAttestation(): AttestationData {
    return this.attestation;
  }

  /** Used by the connection handler to open inbound encrypted frames. */
  get encryption(): EnclaveEncryptionKeypair {
    return this.encryptionKeypair;
  }

  isPlaintextAllowed(method: RpcMethod): boolean {
    return PLAINTEXT_METHODS.has(method);
  }

  openEncryptedPayload(payload: Buffer): Promise<{
    innerPlaintext: Buffer;
    sealResponse: (innerPlaintext: Buffer) => Promise<Buffer>;
  }> {
    return openRequest(this.encryptionKeypair, payload);
  }

  async handle(method: RpcMethod, rawParams: unknown): Promise<unknown> {
    const params = await parseParams(method, rawParams);
    switch (method) {
      case 'getAttestation':
        return this.attestation;
      case 'signTokenOperation': {
        return await this.signer.signTokenOperation(params as TokenOperation);
      }
      case 'signExitFinalization':
        return await this.signer.signExitFinalization(params as ExitFinalizationInput);
      case 'signFrozenNotesEscapeDoorFinalization':
        return await this.signer.signFrozenNotesEscapeDoorFinalization(
          params as FrozenNotesEscapeDoorFinalizationInput,
        );
      case 'signFrozenMessageEscapeDoorFinalization':
        return await this.signer.signFrozenMessageEscapeDoorFinalization(
          params as FrozenMessageEscapeDoorFinalizationInput,
        );
      case 'signUnprocessedMessageEscapeDoorFinalization':
        return await this.signer.signUnprocessedMessageEscapeDoorFinalization(
          params as UnprocessedMessageEscapeDoorFinalizationInput,
        );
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
    response = await dispatchFrame(dispatcher, payload);
  } catch (err) {
    logEnclaveError('outer', err);
    response = encodeErrorResponse(err);
  }
  socket.write(frame(response));
  socket.end();
}

async function dispatchFrame(dispatcher: EnclaveDispatcher, payload: Buffer): Promise<string> {
  const req = await decodeRequest(payload.toString('utf8'));
  if (req.kind === 'plaintext') {
    if (!dispatcher.isPlaintextAllowed(req.method)) {
      throw new Error(`method not allowed in plaintext: ${req.method}`);
    }
    const result = await dispatcher.handle(req.method, req.params);
    return encodeOkResponse(result);
  }
  // Encrypted: open the outer payload, dispatch the inner JSON-RPC, and seal the response.
  const opened = await dispatcher.openEncryptedPayload(req.payload);
  const innerJson = opened.innerPlaintext.toString('utf8');
  const innerResponseJson = await dispatchInner(dispatcher, innerJson);
  const sealed = await opened.sealResponse(Buffer.from(innerResponseJson, 'utf8'));
  return encodeEncryptedResponse(sealed);
}

async function dispatchInner(dispatcher: EnclaveDispatcher, innerJson: string): Promise<string> {
  try {
    const inner = await decodeRequest(innerJson);
    if (inner.kind !== 'plaintext') {
      throw new Error('encrypted-in-encrypted requests are not allowed');
    }
    const result = await dispatcher.handle(inner.method, inner.params);
    return encodeOkResponse(result);
  } catch (err) {
    logEnclaveError('inner', err);
    return encodeErrorResponse(err);
  }
}

function sendErrorAndClose(socket: net.Socket, err: unknown): void {
  logEnclaveError('frame', err);
  try {
    socket.write(frame(encodeErrorResponse(err)));
  } finally {
    socket.end();
  }
}

/**
 * Log dispatch errors to stderr so the enclave's journalctl shows them. Without this, errors
 * just get encoded into the response envelope and the enclave looks idle from the host.
 * Stack traces are emitted because the enclave is single-tenant and these errors are signal,
 * not data leakage (the inner method is already known to the operator from the wire envelope
 * before encryption — only inner payload contents are sensitive).
 */
function logEnclaveError(stage: string, err: unknown): void {
  const e = err instanceof Error ? err : new Error(String(err));
  console.error(`[oxide-tee enclave] ${stage} error:`, e.stack ?? e.message);
}
