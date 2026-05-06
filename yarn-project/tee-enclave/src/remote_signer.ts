import { Point } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/stdlib/block';

import {
  type BridgeContext,
  type ExitFinalizationInput,
  type ExitFinalizationOutput,
  type ForcedExitFinalizationInput,
  type ForcedExitFinalizationOutput,
  type SignTokenOperationOutput,
  type TeeSigner,
  type TokenOperation,
} from '@oxide/tee/types.js';

import * as net from 'node:net';

import { verifyAttestation } from './attestation_verify.js';
import {
  type AttestationData,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  decodeResponse,
  decodeResponseEnvelope,
  encodeEncryptedRequest,
  encodeRequest,
  parseInnerResult,
} from './codec.js';
import { sealRequest } from './encryption.js';
import { FrameReader, frame } from './framing.js';

/**
 * One round-trip per call: ship a JSON request, get a JSON response. The wire format the
 * enclave dispatches against is the same regardless of transport — what differs is just
 * "how do bytes get there." VSOCK + TCP transports open a fresh socket and frame
 * length-prefixed JSON; HTTP wraps the framed request in an HTTP POST body.
 */
export interface RemoteTeeSignerTransport {
  roundTrip(reqJson: string, timeoutMs: number): Promise<string>;
}

/**
 * Shared socket round-trip used by both VSOCK and TCP transports. Opens the socket via the
 * caller-supplied factory, writes one framed request, reads one framed response, closes.
 */
async function socketRoundTrip(
  connect: () => Promise<net.Socket>,
  reqJson: string,
  timeoutMs: number,
): Promise<string> {
  const sock = await connect();
  return new Promise<string>((resolve, reject) => {
    const reader = new FrameReader();
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`Enclave RPC timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    sock.on('data', (chunk: Buffer) => {
      try {
        const messages = reader.push(chunk);
        if (messages.length > 0) {
          clearTimeout(timer);
          sock.destroy();
          resolve(messages[0].toString('utf8'));
        }
      } catch (err) {
        clearTimeout(timer);
        sock.destroy();
        reject(err);
      }
    });
    sock.once('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    sock.once('close', () => {
      clearTimeout(timer);
    });
    sock.write(frame(reqJson));
  });
}

export class VsockTransport implements RemoteTeeSignerTransport {
  constructor(
    private readonly cid: number,
    private readonly port: number,
  ) {}

  roundTrip(reqJson: string, timeoutMs: number): Promise<string> {
    return socketRoundTrip(() => this.connect(), reqJson, timeoutMs);
  }

  private connect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: `vm(${this.cid})`, port: this.port } as net.NetConnectOpts, () =>
        resolve(sock),
      );
      sock.once('error', err => reject(err));
    });
  }
}

/**
 * For local-dev and tests: enclave runs as a normal Node process listening on TCP (loopback
 * with a fixed port for `start:local`, port 0 for self-contained tests).
 * Same wire format as `VsockTransport` — production swaps the transport, not the protocol.
 */
export class TcpTransport implements RemoteTeeSignerTransport {
  constructor(
    private readonly host: string,
    private readonly port: number,
  ) {}

  roundTrip(reqJson: string, timeoutMs: number): Promise<string> {
    return socketRoundTrip(() => this.connect(), reqJson, timeoutMs);
  }

  private connect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port }, () => resolve(sock));
      sock.once('error', err => reject(err));
    });
  }
}

/**
 * For production-shape testing: client (laptop) talks to a thin HTTP proxy on the operator's
 * EC2 host. The proxy bridges HTTP→VSOCK to the enclave. Wire body is the same length-prefixed
 * framed JSON the socket transports use, so the proxy is a dumb passthrough.
 */
export class HttpTransport implements RemoteTeeSignerTransport {
  constructor(private readonly url: string) {}

  async roundTrip(reqJson: string, timeoutMs: number): Promise<string> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const reqBytes = frame(reqJson);
      // fetch's BodyInit (DOM types) doesn't cleanly accept Buffer<ArrayBufferLike>; copy into
      // a fresh ArrayBuffer (always a BodyInit) to satisfy the type checker. Allocations are
      // small enough relative to the network round-trip cost that this is fine.
      const body = new ArrayBuffer(reqBytes.byteLength);
      new Uint8Array(body).set(reqBytes);
      const resp = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body,
        signal: ac.signal,
      });
      if (!resp.ok) {
        throw new Error(`Enclave proxy returned HTTP ${resp.status}: ${await safeReadText(resp)}`);
      }
      const respBytes = Buffer.from(await resp.arrayBuffer());
      const reader = new FrameReader();
      const [frame0] = reader.push(respBytes);
      if (!frame0) {
        throw new Error('Enclave proxy returned a body with no complete frame');
      }
      return frame0.toString('utf8');
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') {
        throw new Error(`Enclave RPC timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function safeReadText(resp: Response): Promise<string> {
  try {
    return await resp.text();
  } catch {
    return '';
  }
}

export interface RemoteTeeSignerOptions {
  timeoutMs?: number;
  /**
   * Allow real-Nitro (non-stub) attestations whose user_data we don't verify in-process yet.
   * Default `false` — set explicitly only after externally verifying the COSE_Sign1 doc.
   */
  allowUnverifiedNitro?: boolean;
}

/**
 * `TeeSigner` that proxies every signing call to an enclave over a framed JSON RPC.
 * Keys never leave the enclave; this object holds only the public key + eth address it
 * fetched at `init`/`getAttestation` time.
 *
 * Confidentiality: by default every RPC except `getAttestation` is HPKE-sealed to the
 * enclave's static X25519 pubkey (committed in attestation user_data). The transport host
 * (operator) only ever sees ciphertext + the plaintext getAttestation exchange.
 */
export class RemoteTeeSigner implements TeeSigner {
  private cachedAttestation?: AttestationData;
  private verifiedEncryptionPubkey?: Buffer;
  private readonly timeoutMs: number;
  private readonly bridgeContext: BridgeContext;
  private readonly allowUnverifiedNitro: boolean;

  constructor(
    private readonly transport: RemoteTeeSignerTransport,
    bridgeContext: BridgeContext,
    options: RemoteTeeSignerOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.bridgeContext = bridgeContext;
    this.allowUnverifiedNitro = options.allowUnverifiedNitro ?? false;
  }

  /**
   * Fetch the boot attestation, recompute the expected user_data from the bridge context, and
   * compare against the embedded user_data. On success the encryption pubkey is cached and
   * trusted; on mismatch this throws and no encrypted RPC will be issued. Must be called once
   * before any signing method or before reading `publicKey` / `ethAddress`.
   */
  async getAttestation(): Promise<AttestationData> {
    const result = await this.callPlaintext('getAttestation', undefined);
    this.cachedAttestation = result;
    this.verifyAttestation();
    return result;
  }

  /**
   * Re-run user_data verification against the cached attestation. Mostly useful in tests; in
   * production every `getAttestation` call already verifies before returning.
   */
  verifyAttestation(): Buffer {
    const attestation = this.requireAttestation();
    const verified = verifyAttestation(attestation, this.bridgeContext, {
      allowUnverifiedNitro: this.allowUnverifiedNitro,
    });
    this.verifiedEncryptionPubkey = verified.encryptionPublicKey;
    return verified.encryptionPublicKey;
  }

  get publicKey(): Point {
    const a = this.requireAttestation();
    return new Point(a.publicKeyX, a.publicKeyY, false);
  }

  get ethAddress(): EthAddress {
    return this.requireAttestation().ethAddress;
  }

  withBridgeContext(_bridgeContext: BridgeContext): TeeSigner {
    throw new Error(
      'RemoteTeeSigner.withBridgeContext is unsupported: the enclave is pinned to a single bridge at boot. Run a separate enclave instance for each bridge.',
    );
  }

  signTokenOperation(operation: TokenOperation, mintBypass: boolean): Promise<SignTokenOperationOutput> {
    return this.call('signTokenOperation', { operation, mintBypass });
  }

  signExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput> {
    return this.call('signExitFinalization', input);
  }

  signFrozenExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput> {
    return this.call('signFrozenExitFinalization', input);
  }

  signForcedExitFinalization(input: ForcedExitFinalizationInput): Promise<ForcedExitFinalizationOutput> {
    return this.call('signForcedExitFinalization', input);
  }

  private requireAttestation(): AttestationData {
    if (!this.cachedAttestation) {
      throw new Error('RemoteTeeSigner: call getAttestation() before reading publicKey/ethAddress');
    }
    return this.cachedAttestation;
  }

  private requireEncryptionPubkey(): Buffer {
    if (!this.verifiedEncryptionPubkey) {
      throw new Error(
        'RemoteTeeSigner: encryption pubkey not verified — call verifyAttestation(bridgeContext) ' +
          'or pass `bridgeContext` to the constructor before issuing signing calls',
      );
    }
    return this.verifiedEncryptionPubkey;
  }

  /** Plaintext path — only `getAttestation` may use it. */
  private async callPlaintext<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
    const respJson = await this.transport.roundTrip(encodeRequest(method, params), this.timeoutMs);
    return await decodeResponse(method, respJson);
  }

  private async call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
    const recipient = this.requireEncryptionPubkey();
    const innerJson = encodeRequest(method, params);
    const sealed = await sealRequest(recipient, Buffer.from(innerJson, 'utf8'));
    const respJson = await this.transport.roundTrip(encodeEncryptedRequest(sealed.wirePayload), this.timeoutMs);
    const env = await decodeResponseEnvelope(respJson);
    if (env.kind === 'error') {
      throw new Error(`Enclave RPC error (${method}): ${env.error}`);
    }
    if (env.kind !== 'encrypted') {
      throw new Error(`Enclave RPC error (${method}): expected encrypted response, got plaintext`);
    }
    const innerPlaintext = await sealed.openResponse(env.ciphertext);
    const inner = await decodeResponseEnvelope(innerPlaintext.toString('utf8'));
    if (inner.kind === 'error') {
      throw new Error(`Enclave RPC error (${method}): ${inner.error}`);
    }
    if (inner.kind !== 'plaintext') {
      throw new Error(`Enclave RPC error (${method}): nested encrypted response is not allowed`);
    }
    return await parseInnerResult(method, inner.result);
  }
}
