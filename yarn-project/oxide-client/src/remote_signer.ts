import { Point } from '@aztec/aztec.js/fields';
import { Buffer32 } from '@aztec/foundation/buffer';
import type { EthAddress } from '@aztec/stdlib/block';

import { TEEPortalContract } from '@oxide/l1-contracts/tee_portal.js';
import type { AttestationData } from '@oxide/tee-attestation/attestation_data.js';
import {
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
  ExitFinalizationInput,
  ExitFinalizationOutput,
  FrozenNotesExitFinalizationInput,
  FrozenNotesExitFinalizationOutput,
  SignTokenOperationOutput,
  TeeSigner,
  TokenOperation,
  UnclaimedDepositExitFinalizationInput,
  UnclaimedDepositExitFinalizationOutput,
} from '@oxide/tee/types.js';

export interface RemoteTeeSignerOptions {
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * `TeeSigner` that proxies every signing call to an enclave over HTTP. Keys never leave the
 * enclave; this object holds only the public key + eth address fetched from the enclave's boot
 * attestation, plus the matching on-chain binding the portal verified at register time.
 *
 * Wire model: each call is one HTTP POST to a thin proxy in front of the enclave. The HTTP
 * body is a length-prefixed framed JSON request; the proxy passes it through to the enclave's
 * RPC server (TCP loopback in dev, TCP loopback → socat → VSOCK in prod) and returns the
 * framed response verbatim.
 *
 * Confidentiality: by default every RPC except `getAttestation` is HPKE-sealed to the
 * enclave's static X25519 pubkey (committed in attestation user_data). The proxy host
 * (operator) only ever sees ciphertext + the plaintext getAttestation exchange.
 *
 * Construction: use the static {@link connect} for the normal case — it fetches the
 * attestation, looks up the on-chain binding, and cross-checks them. The bare constructor is
 * exposed only for the bootstrap flow where the binding doesn't exist yet
 * (`register_enclave.ts`), which uses the static {@link getAttestation} on its own.
 */
export class RemoteTeeSigner implements TeeSigner {
  private readonly timeoutMs: number;

  constructor(
    public readonly url: string,
    public readonly attestation: AttestationData,
    options: RemoteTeeSignerOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Fetch the enclave's boot attestation, look up the on-chain TEE binding the portal has for
   * its eth address, and assert (a) the binding exists, (b) its PCR0 is in the approved set,
   * and (c) the attestation's `(grumpkin pubkey, x25519 pubkey)` match the binding's keys.
   * Throws on any mismatch — never returns a signer pointing at unverified key material.
   */
  static async connect(
    url: string,
    portal: TEEPortalContract,
    options: RemoteTeeSignerOptions = {},
  ): Promise<RemoteTeeSigner> {
    const attestation = await RemoteTeeSigner.getAttestation(url, options.timeoutMs);
    const { publicKeyX, publicKeyY, ethAddress, encryptionPublicKey } = attestation.userData;

    const binding = await portal.getTeeBinding(ethAddress);
    if (!binding || binding.pcr0Hash.isZero()) {
      throw new Error(`TEE ${ethAddress} not registered in portal`);
    }

    const isPcr0Approved = await portal.isPcr0Approved(binding.pcr0Hash);
    if (!isPcr0Approved) {
      throw new Error(`TEE ${ethAddress} PCR0 not approved in portal`);
    }

    if (
      !publicKeyX.equals(binding.keys.pubKeyX) ||
      !publicKeyY.equals(binding.keys.pubKeyY) ||
      !encryptionPublicKey.equals(binding.keys.x25519PubKey)
    ) {
      throw new Error(`TEE ${ethAddress} attestation does not match the data registered in the portal`);
    }

    return new RemoteTeeSigner(url, attestation, options);
  }

  static async getAttestation(url: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<AttestationData> {
    const respJson = await roundTrip(url, encodeRequest('getAttestation', undefined), timeoutMs);
    return await decodeResponse('getAttestation', respJson);
  }

  get publicKey(): Point {
    return new Point(this.attestation.userData.publicKeyX, this.attestation.userData.publicKeyY, false);
  }

  get ethAddress(): EthAddress {
    return this.attestation.userData.ethAddress;
  }

  get encryptionPublicKey(): Buffer32 {
    return this.attestation.userData.encryptionPublicKey;
  }

  signTokenOperation(operation: TokenOperation): Promise<SignTokenOperationOutput> {
    return this.call('signTokenOperation', operation);
  }

  signExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput> {
    return this.call('signExitFinalization', input);
  }

  signFrozenExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput> {
    return this.call('signFrozenExitFinalization', input);
  }

  signFrozenNotesExitFinalization(input: FrozenNotesExitFinalizationInput): Promise<FrozenNotesExitFinalizationOutput> {
    return this.call('signFrozenNotesExitFinalization', input);
  }

  signUnclaimedDepositExitFinalization(
    input: UnclaimedDepositExitFinalizationInput,
  ): Promise<UnclaimedDepositExitFinalizationOutput> {
    return this.call('signUnclaimedDepositExitFinalization', input);
  }

  private async call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
    const recipient = this.encryptionPublicKey.toBuffer();
    const innerJson = encodeRequest(method, params);
    const sealed = await sealRequest(recipient, Buffer.from(innerJson, 'utf8'));
    const respJson = await roundTrip(this.url, encodeEncryptedRequest(sealed.wirePayload), this.timeoutMs);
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

/**
 * One HTTP POST per call. Body is a length-prefixed framed JSON request; response body is a
 * single framed JSON response. AbortController bounds the wait by `timeoutMs`.
 */
async function roundTrip(url: string, reqJson: string, timeoutMs?: number): Promise<string> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const reqBytes = frame(reqJson);
    // fetch's BodyInit (DOM types) doesn't cleanly accept Buffer<ArrayBufferLike>; copy into
    // a fresh ArrayBuffer (always a BodyInit) to satisfy the type checker.
    const body = new ArrayBuffer(reqBytes.byteLength);
    new Uint8Array(body).set(reqBytes);
    const resp = await fetch(url, {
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
      throw new Error(`Enclave RPC timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
