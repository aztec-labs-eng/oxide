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
 * Opens a single socket per RPC round-trip. Implementations: VsockTransport (production),
 * UnixSocketTransport (tests + dev).
 */
export interface RemoteTeeSignerTransport {
  connect(): Promise<net.Socket>;
}

export class VsockTransport implements RemoteTeeSignerTransport {
  constructor(
    private readonly cid: number,
    private readonly port: number,
  ) {}

  connect(): Promise<net.Socket> {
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

  connect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port }, () => resolve(sock));
      sock.once('error', err => reject(err));
    });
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
    const respJson = await this.roundTrip(encodeRequest(method, params));
    return await decodeResponse(method, respJson);
  }

  private async call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
    const recipient = this.requireEncryptionPubkey();
    const innerJson = encodeRequest(method, params);
    const sealed = await sealRequest(recipient, Buffer.from(innerJson, 'utf8'));
    const respJson = await this.roundTrip(encodeEncryptedRequest(sealed.wirePayload));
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

  private async roundTrip(reqJson: string): Promise<string> {
    const sock = await this.transport.connect();
    return new Promise<string>((resolve, reject) => {
      const reader = new FrameReader();
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`Enclave RPC timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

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
}
