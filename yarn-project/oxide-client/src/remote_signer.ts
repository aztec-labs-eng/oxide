import { Point } from '@aztec/aztec.js/fields';
import { Buffer32 } from '@aztec/foundation/buffer';
import type { EthAddress } from '@aztec/stdlib/block';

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
} from '@oxide/tee/codec.js';
import { sealRequest } from '@oxide/tee/encryption.js';
import { FrameReader, frame } from '@oxide/tee/framing.js';
import type {
  BridgeContext,
  ExitFinalizationInput,
  ExitFinalizationOutput,
  ForcedExitFinalizationInput,
  ForcedExitFinalizationOutput,
  SignTokenOperationOutput,
  TeeSigner,
  TokenOperation,
} from '@oxide/tee/types.js';

import { verifyAttestation } from './attestation_verify.js';

export interface RemoteTeeSignerOptions {
  timeoutMs?: number;
  /**
   * Optional trust anchors for the COSE certificate chain. Omit when the caller can't supply
   * one out-of-band (the chain walk + signature verification still happen — only the
   * trust-anchor pinning is skipped). Pass the real AWS Nitro root cert here once it's wired
   * into the operator scripts to pin against a known anchor.
   */
  trustedRootCertificates?: Buffer[];
}

/**
 * `TeeSigner` that proxies every signing call to an enclave over HTTP. Keys never leave the
 * enclave; this object holds only the public key + eth address it fetched at
 * `init`/`getAttestation` time.
 *
 * Wire model: each call is one HTTP POST to a thin proxy in front of the enclave. The HTTP
 * body is a length-prefixed framed JSON request; the proxy passes it through to the enclave's
 * RPC server (TCP loopback in dev, TCP loopback → socat → VSOCK in prod) and returns the
 * framed response verbatim.
 *
 * Confidentiality: by default every RPC except `getAttestation` is HPKE-sealed to the
 * enclave's static X25519 pubkey (committed in attestation user_data). The proxy host
 * (operator) only ever sees ciphertext + the plaintext getAttestation exchange.
 */
export class RemoteTeeSigner implements TeeSigner {
  private cachedAttestation?: AttestationData;
  private verifiedEncryptionPubkey?: Buffer;
  private readonly timeoutMs: number;
  private readonly bridgeContext: BridgeContext;
  private readonly trustedRootCertificates?: Buffer[];

  constructor(
    private readonly url: string,
    bridgeContext: BridgeContext,
    options: RemoteTeeSignerOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.bridgeContext = bridgeContext;
    this.trustedRootCertificates = options.trustedRootCertificates;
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
      trustedRootCertificates: this.trustedRootCertificates,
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

  get encryptionPublicKey(): Buffer32 {
    return Buffer32.fromBuffer(this.requireAttestation().encryptionPublicKey);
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

  /**
   * One HTTP POST per call. Body is a length-prefixed framed JSON request; response body is a
   * single framed JSON response. AbortController bounds the wait by `timeoutMs`.
   */
  private async roundTrip(reqJson: string): Promise<string> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const reqBytes = frame(reqJson);
      // fetch's BodyInit (DOM types) doesn't cleanly accept Buffer<ArrayBufferLike>; copy into
      // a fresh ArrayBuffer (always a BodyInit) to satisfy the type checker.
      const body = new ArrayBuffer(reqBytes.byteLength);
      new Uint8Array(body).set(reqBytes);
      const resp = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body,
        signal: ac.signal,
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`Enclave proxy returned HTTP ${resp.status}: ${text}`);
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
        throw new Error(`Enclave RPC timed out after ${this.timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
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
}
