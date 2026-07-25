import { keccak256 } from '@aztec/foundation/crypto/keccak';
import { EthAddress } from '@aztec/stdlib/block';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import {
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  decodeResponse,
  decodeResponseEnvelope,
  encodeEncryptedRequest,
  encodeRequest,
  parseInnerResult,
} from '@oxide/oxide-lib/codec.js';
import { P256PublicKey, sealRequest } from '@oxide/oxide-lib/encryption.js';
import { FrameReader, frame } from '@oxide/oxide-lib/framing.js';
import type {
  FrozenDepositRefundFinalizationInput,
  FrozenDepositRefundFinalizationOutput,
  FrozenNotesRefundFinalizationInput,
  FrozenNotesRefundFinalizationOutput,
  SecpPublicKey,
  SignTokenOperationOutput,
  TeeSigner,
  TokenOperation,
  UnprocessedDepositRefundFinalizationInput,
  UnprocessedDepositRefundFinalizationOutput,
  WithdrawalFinalizationInput,
  WithdrawalFinalizationOutput,
} from '@oxide/oxide-lib/types.js';

import { PermanentError } from './errors.js';

export interface RemoteTeeSignerOptions {
  timeoutMs?: number;
}

/** Mirrors `OxidePortal.sol`'s derivation, which is how a registration is keyed without trusting a caller. */
function ethAddressFromSecpPublicKey(publicKey: SecpPublicKey): EthAddress {
  const hash = keccak256(Buffer.concat([publicKey.x.toBuffer(), publicKey.y.toBuffer()]));
  return new EthAddress(hash.subarray(12));
}

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * `TeeSigner` that proxies every signing call to an enclave over HTTP, one POST per call, HPKE-sealed to the
 * enclave's attested P-256 key so the proxy operator only sees ciphertext.
 *
 * Prefer {@link connect}, which cross-checks the attestation against the on-chain binding. The bare constructor
 * exists for the bootstrap flow, where no binding exists yet.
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
   * Fetch the enclave's boot attestation and check it against the TEE binding the portal registered. Throws rather
   * than ever returning a signer pointing at unverified key material.
   */
  static async connect(
    url: string,
    portal: OxidePortalContract,
    options: RemoteTeeSignerOptions = {},
  ): Promise<RemoteTeeSigner> {
    const attestation = await RemoteTeeSigner.getAttestation(url, options.timeoutMs);
    const { publicKeyX, publicKeyY, encPubKeyX, encPubKeyY } = attestation.userData;

    const ethAddress = ethAddressFromSecpPublicKey({ x: publicKeyX, y: publicKeyY });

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
      !encPubKeyX.equals(binding.keys.encPubKeyX) ||
      !encPubKeyY.equals(binding.keys.encPubKeyY)
    ) {
      throw new Error(`TEE ${ethAddress} attestation does not match the data registered in the portal`);
    }

    return new RemoteTeeSigner(url, attestation, options);
  }

  static async getAttestation(url: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<AttestationData> {
    const respJson = await roundTrip(url, encodeRequest('getAttestation', undefined), timeoutMs);
    return await decodeResponse('getAttestation', respJson);
  }

  get publicKey(): SecpPublicKey {
    return {
      x: this.attestation.userData.publicKeyX,
      y: this.attestation.userData.publicKeyY,
    };
  }

  get ethAddress(): EthAddress {
    return ethAddressFromSecpPublicKey(this.publicKey);
  }

  get encryptionPublicKey(): P256PublicKey {
    return P256PublicKey.fromCoordinates({
      x: this.attestation.userData.encPubKeyX,
      y: this.attestation.userData.encPubKeyY,
    });
  }

  signTokenOperation(operation: TokenOperation): Promise<SignTokenOperationOutput> {
    return this.call('signTokenOperation', operation);
  }

  signWithdrawalFinalization(input: WithdrawalFinalizationInput): Promise<WithdrawalFinalizationOutput> {
    return this.call('signWithdrawalFinalization', input);
  }

  signFrozenNotesRefundFinalization(
    input: FrozenNotesRefundFinalizationInput,
  ): Promise<FrozenNotesRefundFinalizationOutput> {
    return this.call('signFrozenNotesRefundFinalization', input);
  }

  signFrozenDepositRefundFinalization(
    input: FrozenDepositRefundFinalizationInput,
  ): Promise<FrozenDepositRefundFinalizationOutput> {
    return this.call('signFrozenDepositRefundFinalization', input);
  }

  signUnprocessedDepositRefundFinalization(
    input: UnprocessedDepositRefundFinalizationInput,
  ): Promise<UnprocessedDepositRefundFinalizationOutput> {
    return this.call('signUnprocessedDepositRefundFinalization', input);
  }

  private async call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
    const innerJson = encodeRequest(method, params);
    const sealed = await sealRequest(this.encryptionPublicKey, Buffer.from(innerJson, 'utf8'));
    const respJson = await roundTrip(this.url, encodeEncryptedRequest(sealed.wirePayload), this.timeoutMs);
    const env = await decodeResponseEnvelope(respJson);
    // The enclave is deterministic over a request, so an application-level verdict is permanent.
    if (env.kind === 'error') {
      throw new PermanentError(`Enclave RPC error (${method}): ${env.error}`);
    }
    if (env.kind !== 'encrypted') {
      throw new PermanentError(`Enclave RPC error (${method}): expected encrypted response, got plaintext`);
    }
    const innerPlaintext = await sealed.openResponse(env.ciphertext);
    const inner = await decodeResponseEnvelope(innerPlaintext.toString('utf8'));
    if (inner.kind === 'error') {
      throw new PermanentError(`Enclave RPC error (${method}): ${inner.error}`);
    }
    if (inner.kind !== 'plaintext') {
      throw new PermanentError(`Enclave RPC error (${method}): nested encrypted response is not allowed`);
    }
    return await parseInnerResult(method, inner.result);
  }
}

/** POSTs one length-prefixed frame to the proxy and returns the single frame it responds with. */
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
