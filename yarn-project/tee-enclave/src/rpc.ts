import {
  type RpcMethod,
  decodeRequest,
  encodeEncryptedResponse,
  encodeErrorResponse,
  encodeOkResponse,
  parseParams,
} from '@oxide/oxide-lib/codec.js';
import { openRequest } from '@oxide/oxide-lib/encryption.js';
import { FrameReader, frame } from '@oxide/oxide-lib/framing.js';
import { portalContextEquals } from '@oxide/oxide-lib/portal_context.js';
import type { PortalContext } from '@oxide/oxide-lib/types.js';

import * as net from 'node:net';

import type { SignatureBudget } from './signature_budget.js';
import { LocalTeeSigner } from './signer.js';
import type { EnclaveKeyMaterial } from './worker_data.js';

export interface EnclaveDispatcher {
  handle(method: RpcMethod, params: unknown, context: PortalContext | undefined): Promise<unknown>;
  isPlaintextAllowed(method: RpcMethod): boolean;
  openEncryptedPayload(
    payload: Buffer,
    context: PortalContext | undefined,
  ): Promise<{
    innerPlaintext: Buffer;
    sealResponse: (innerPlaintext: Buffer) => Promise<Buffer>;
  }>;
}

/**
 * Methods clients are allowed to call without encryption. Currently only the bootstrap RPC —
 * everything else carries private payloads and must be tunneled through HPKE.
 */
const PLAINTEXT_METHODS: ReadonlySet<RpcMethod> = new Set(['getAttestation']);

/**
 * Per-worker dispatcher over the shared enclave key material.
 */
export class EnclaveSession implements EnclaveDispatcher {
  constructor(
    private readonly material: EnclaveKeyMaterial,
    private readonly budget: SignatureBudget,
  ) {}

  isPlaintextAllowed(method: RpcMethod): boolean {
    return PLAINTEXT_METHODS.has(method);
  }

  openEncryptedPayload(
    payload: Buffer,
    context: PortalContext | undefined,
  ): Promise<{
    innerPlaintext: Buffer;
    sealResponse: (innerPlaintext: Buffer) => Promise<Buffer>;
  }> {
    return openRequest(this.material.encryptionKeypair, payload, context);
  }

  async handle(method: RpcMethod, rawParams: unknown, context: PortalContext | undefined): Promise<unknown> {
    if (method === 'getAttestation') {
      return this.material.attestation;
    }
    // Refuse a contextless request before schema-parsing its potentially huge params.
    if (!context) {
      throw new Error(`${method} requires a portal context in the sealed request`);
    }
    const params = await parseParams(method, rawParams);
    const signer = new LocalTeeSigner(this.material.signingKey, context, this.budget);
    return await signer[method](params as never);
  }
}

/** Turns one request frame into a response JSON string. Never throws. */
export type FrameHandler = (payload: Buffer) => Promise<string>;

/**
 * Bind a framed-RPC server to a socket. Every connection carries one request frame, gets one
 * response frame, then closes — matches the round-trip pattern the client transport expects.
 */
export function startRpcServer(
  handleRequest: FrameHandler,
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
      respond(socket, handleRequest, frames[0]).catch(err => {
        logEnclaveError('respond', err);
        socket.destroy();
      });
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

async function respond(socket: net.Socket, handleRequest: FrameHandler, payload: Buffer): Promise<void> {
  let response: string;
  try {
    response = await handleRequest(payload);
  } catch (err) {
    logEnclaveError('handle', err);
    response = encodeErrorResponse(err);
  }
  // A response that overflows the frame cap (e.g. an amplified error message) must not crash the enclave.
  let framed: Buffer;
  try {
    framed = frame(response);
  } catch (err) {
    logEnclaveError('frame', err);
    framed = frame(encodeErrorResponse(new Error('response too large')));
  }
  socket.write(framed);
  socket.end();
}

/** Dispatch one request frame against a session and encode the response. Never throws. */
export async function processFrame(dispatcher: EnclaveDispatcher, payload: Buffer): Promise<string> {
  try {
    return await dispatchFrame(dispatcher, payload);
  } catch (err) {
    logEnclaveError('outer', err);
    return encodeErrorResponse(err);
  }
}

async function dispatchFrame(dispatcher: EnclaveDispatcher, payload: Buffer): Promise<string> {
  const req = await decodeRequest(payload.toString('utf8'));
  if (req.kind === 'plaintext') {
    if (!dispatcher.isPlaintextAllowed(req.method)) {
      throw new Error(`method not allowed in plaintext: ${req.method}`);
    }
    const result = await dispatcher.handle(req.method, req.params, undefined);
    return encodeOkResponse(result);
  }
  // The plaintext label, when present, is the payload's additional authenticated data (AAD): opening fails on a
  // label the sender did not seal under.
  const opened = await dispatcher.openEncryptedPayload(req.payload, req.context);
  const innerJson = opened.innerPlaintext.toString('utf8');
  const innerResponseJson = await dispatchInner(dispatcher, innerJson, req.context);
  const sealed = await opened.sealResponse(Buffer.from(innerResponseJson, 'utf8'));
  return encodeEncryptedResponse(sealed);
}

async function dispatchInner(
  dispatcher: EnclaveDispatcher,
  innerJson: string,
  label: PortalContext | undefined,
): Promise<string> {
  try {
    const inner = await decodeRequest(innerJson);
    if (inner.kind !== 'plaintext') {
      throw new Error('encrypted-in-encrypted requests are not allowed');
    }
    // Reject a request whose plaintext label disagrees with the context inside the sealed payload.
    if (label && (!inner.context || !portalContextEquals(label, inner.context))) {
      throw new Error('plaintext context label does not match the sealed portal context');
    }
    const result = await dispatcher.handle(inner.method, inner.params, inner.context);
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
 * Log dispatch errors to stderr so the enclave's journalctl shows them.
 *
 * The error message can embed private info (balance amounts, refund `l2Recipient`); safe to log only because
 * production seals enclave stderr in the Nitro VM.
 */
export function logEnclaveError(stage: string, err: unknown): void {
  const e = err instanceof Error ? err : new Error(String(err));
  let detail: string;
  try {
    // `.stack`/`.message` materialize the message string, which can overflow V8's max length for an amplified ZodError
    // and throw ERR_STRING_TOO_LONG. Logging must never throw.
    detail = e.stack ?? e.message;
  } catch {
    detail = '<error detail too large to render>';
  }
  console.error(`[oxide-tee enclave] ${stage} error:`, detail);
}
