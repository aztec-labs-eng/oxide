// HPKE wrapper for E2E encryption between client and enclave.
//
// Suite: KEM MLKEM1024-P384 (0x0051) + HKDF-SHA384 + AES-256-GCM, mode_base. MLKEM1024-P384 is the hybrid KEM of the
// IETF CFRG hybrid-KEM draft (draft-irtf-cfrg-hybrid-kems) with the HPKE KEM ID of the HPKE-PQ draft
// (draft-ietf-hpke-pq): ML-KEM-1024 and P-384 ECDH, combined with SHA3-256. A request stays confidential while either
// ML-KEM-1024 or P-384 holds, so recorded requests stay safe from a future quantum computer.
//
// Clients run this module, also in a browser, so it does not import `node:*`. Clients encapsulate with
// `@noble/post-quantum`, which handles only the per-request ephemeral secrets. The enclave decapsulates with OpenSSL
// through `encryption_native.ts`, so its long-lived key stays out of JS arithmetic.
//
// One round-trip per HPKE context: per-request ephemeral sender keys give per-request forward
// secrecy. The response key is fresh too (it depends on the per-request encapsulation), so
// using a fixed-zero nonce for the single response is safe.
import {
  Aes256Gcm,
  type CipherSuite,
  CipherSuite as CipherSuiteImpl,
  HkdfSha384,
  type KemInterface,
  type RecipientContextParams,
  type SenderContextParams,
} from '@hpke/core';
import { ml_kem1024_p384 as mlKem1024P384 } from '@noble/post-quantum/hybrid.js';

import type { PortalDomain } from './types.js';

const REQUEST_AAD_WITHOUT_DOMAIN = new TextEncoder().encode('oxide-tee/v1/req');
const REQUEST_AAD_WITH_DOMAIN_PREFIX = new TextEncoder().encode('oxide-tee/v1/req-domain');
const RESPONSE_EXPORT_LABEL = new TextEncoder().encode('oxide-tee/v1/response');
const RESPONSE_AAD = new TextEncoder().encode('oxide-tee/v1/resp');
// AES-256-GCM key size.
const RESPONSE_KEY_BYTES = 32;

/** HPKE KEM ID of MLKEM1024-P384 in the HPKE-PQ draft. */
export const KEM_ID_MLKEM1024_P384 = 0x0051;
/** ML-KEM-1024 encapsulation key and ciphertext size. */
export const MLKEM1024_BYTES = 1568;
/** Uncompressed SEC1 P-384 point: 0x04 || X(48) || Y(48). */
export const P384_POINT_BYTES = 97;
/** Npk = Nenc: the ML-KEM-1024 part, then the P-384 point. */
const KEM_PUBKEY_BYTES = MLKEM1024_BYTES + P384_POINT_BYTES;
const KEM_ENC_BYTES = MLKEM1024_BYTES + P384_POINT_BYTES;
const KEM_SECRET_BYTES = 32;
// SEC1 uncompressed-point prefix byte.
const SEC1_UNCOMPRESSED_PREFIX = 0x04;

/**
 * The enclave's HPKE public key, in the KEM's `SerializePublicKey` encoding: the 1568-byte ML-KEM-1024 encapsulation
 * key, then the 97-byte uncompressed SEC1 P-384 point. The same bytes are the encryption key in attestation
 * `user_data` and in `TeeRegistry`.
 */
export class EncryptionPublicKey {
  private constructor(public readonly bytes: Buffer) {}

  static fromBytes(bytes: Buffer): EncryptionPublicKey {
    if (bytes.length !== KEM_PUBKEY_BYTES) {
      throw new Error(`expected a ${KEM_PUBKEY_BYTES}-byte MLKEM1024-P384 public key, got ${bytes.length}`);
    }
    if (bytes[MLKEM1024_BYTES] !== SEC1_UNCOMPRESSED_PREFIX) {
      throw new Error(`expected SEC1 uncompressed prefix 0x04, got 0x${bytes[MLKEM1024_BYTES].toString(16)}`);
    }
    return new EncryptionPublicKey(Buffer.from(bytes));
  }

  equals(other: EncryptionPublicKey): boolean {
    return this.bytes.equals(other.bytes);
  }
}

/** The enclave's decapsulation key. `encryption_native.ts` implements it with OpenSSL. */
export interface EncryptionPrivateKey {
  /** The 32-byte MLKEM1024-P384 shared secret of `enc`. Throws for an invalid `enc`. */
  decapsulate(enc: Uint8Array): Promise<Uint8Array>;
}

/** HPKE keypair held by the enclave for the lifetime of the process. */
export interface EnclaveEncryptionKeypair {
  /** The public key that gets committed into attestation user_data. */
  publicKey: EncryptionPublicKey;
  /** Opaque private key handle — never serialized, lives only in this process. */
  privateKey: EncryptionPrivateKey;
}

/**
 * The HPKE handles this KEM passes around. `@hpke/core` types them as `CryptoKey`, but a WebCrypto key cannot hold an
 * ML-KEM key, so the handles carry the public key bytes or the decapsulation key instead.
 */
type PublicKeyHandle = { readonly kind: 'mlkem1024-p384-public'; readonly bytes: Uint8Array };
type PrivateKeyHandle = { readonly kind: 'mlkem1024-p384-private'; readonly key: EncryptionPrivateKey };

/** MLKEM1024-P384 as an `@hpke/core` KEM. It supports only what `sealRequest` and `openRequest` use. */
class MlKem1024P384 implements KemInterface {
  readonly id = KEM_ID_MLKEM1024_P384 as KemInterface['id'];
  readonly secretSize = KEM_SECRET_BYTES;
  readonly encSize = KEM_ENC_BYTES;
  readonly publicKeySize = KEM_PUBKEY_BYTES;
  readonly privateKeySize = 32;

  serializePublicKey(key: CryptoKey): Promise<ArrayBuffer> {
    return Promise.resolve(toArrayBuffer((key as unknown as PublicKeyHandle).bytes));
  }

  deserializePublicKey(key: ArrayBufferLike | ArrayBufferView): Promise<CryptoKey> {
    const bytes = ArrayBuffer.isView(key)
      ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength)
      : new Uint8Array(key);
    const handle: PublicKeyHandle = {
      kind: 'mlkem1024-p384-public',
      bytes: EncryptionPublicKey.fromBytes(Buffer.from(bytes)).bytes,
    };
    return Promise.resolve(handle as unknown as CryptoKey);
  }

  encap(params: SenderContextParams): Promise<{ sharedSecret: ArrayBuffer; enc: ArrayBuffer }> {
    if (params.ekm !== undefined || params.senderKey !== undefined) {
      throw new Error('MLKEM1024-P384: only mode_base with fresh randomness is supported');
    }
    const { cipherText, sharedSecret } = mlKem1024P384.encapsulate(
      (params.recipientPublicKey as unknown as PublicKeyHandle).bytes,
    );
    return Promise.resolve({ sharedSecret: toArrayBuffer(sharedSecret), enc: toArrayBuffer(cipherText) });
  }

  async decap(params: RecipientContextParams): Promise<ArrayBuffer> {
    if (params.senderPublicKey !== undefined) {
      throw new Error('MLKEM1024-P384: only mode_base is supported');
    }
    const enc = ArrayBuffer.isView(params.enc)
      ? new Uint8Array(params.enc.buffer, params.enc.byteOffset, params.enc.byteLength)
      : new Uint8Array(params.enc);
    if (enc.length !== KEM_ENC_BYTES) {
      throw new Error(`expected a ${KEM_ENC_BYTES}-byte MLKEM1024-P384 encapsulation, got ${enc.length}`);
    }
    return toArrayBuffer(await (params.recipientKey as unknown as PrivateKeyHandle).key.decapsulate(enc));
  }

  serializePrivateKey(): Promise<ArrayBuffer> {
    throw new Error('MLKEM1024-P384: private keys stay in the enclave');
  }

  deserializePrivateKey(): Promise<CryptoKey> {
    throw new Error('MLKEM1024-P384: private keys stay in the enclave');
  }

  importKey(): Promise<CryptoKey> {
    throw new Error('MLKEM1024-P384: use deserializePublicKey');
  }

  generateKeyPair(): Promise<CryptoKeyPair> {
    throw new Error('MLKEM1024-P384: generate keys with encryption_native.ts');
  }

  deriveKeyPair(): Promise<CryptoKeyPair> {
    throw new Error('MLKEM1024-P384: generate keys with encryption_native.ts');
  }
}

let cachedSuite: CipherSuite | undefined;

function suite(): CipherSuite {
  if (!cachedSuite) {
    cachedSuite = new CipherSuiteImpl({ kem: new MlKem1024P384(), kdf: new HkdfSha384(), aead: new Aes256Gcm() });
  }
  return cachedSuite;
}

/**
 * Build the additional authenticated data (AAD) for a sealed request. With a disclosed domain, the AAD
 * commits to all of its values, so decryption fails unless the opener sees the same plaintext domain.
 * Without one, it is a fixed marker, so decryption fails if a domain is injected.
 */
function aadFor(domain?: PortalDomain): Uint8Array {
  if (!domain) {
    return REQUEST_AAD_WITHOUT_DOMAIN;
  }
  return Buffer.concat([REQUEST_AAD_WITH_DOMAIN_PREFIX, domainBytes(domain)]);
}

/**
 * Canonical domain encoding: l1Portal (20 bytes) ‖ l2Token (32) ‖ teeRegistry (20) ‖ l1ChainId (8) ‖
 * rollupVersion (8), big-endian.
 */
function domainBytes(domain: PortalDomain): Buffer {
  const tail = Buffer.alloc(16);
  tail.writeBigUInt64BE(domain.l1ChainId, 0);
  tail.writeBigUInt64BE(domain.rollupVersion, 8);
  return Buffer.concat([domain.l1Portal.toBuffer(), domain.l2Token.toBuffer(), domain.teeRegistry.toBuffer(), tail]);
}

/** Output of `sealRequest`. Caller frames `wirePayload` and sends it; on response, calls `openResponse`. */
export interface SealedRequest {
  wirePayload: Buffer;
  openResponse: (responseCiphertext: Buffer) => Promise<Buffer>;
}

/**
 * Client side: seal an inner JSON-RPC request to the enclave's pubkey. Wire layout: [enc (1665 bytes) ‖ AEAD
 * ciphertext+tag]. A `domain`, when given, must also travel in plaintext with the payload.
 */
export async function sealRequest(
  recipientPublicKey: EncryptionPublicKey,
  plaintext: Buffer,
  domain?: PortalDomain,
): Promise<SealedRequest> {
  const recipient = await suite().kem.deserializePublicKey(toArrayBuffer(recipientPublicKey.bytes));
  const senderCtx = await suite().createSenderContext({ recipientPublicKey: recipient });
  const ciphertext = await senderCtx.seal(toArrayBuffer(plaintext), toArrayBuffer(aadFor(domain)));

  const enc = Buffer.from(senderCtx.enc);
  if (enc.length !== KEM_ENC_BYTES) {
    throw new Error(`unexpected KEM enc size: ${enc.length}`);
  }
  const wirePayload = Buffer.concat([enc, Buffer.from(ciphertext)]);

  const responseKeyBytes = Buffer.from(await senderCtx.export(RESPONSE_EXPORT_LABEL, RESPONSE_KEY_BYTES));
  return {
    wirePayload,
    openResponse: responseCiphertext => openResponseWithKey(responseKeyBytes, responseCiphertext),
  };
}

/** Output of `openRequest`. Dispatcher uses `innerPlaintext` to handle, then `sealResponse` to encode. */
export interface OpenedRequest {
  innerPlaintext: Buffer;
  // TODO(benesjan) returning here this closure is weird. Figure out if better pattern is possible.
  sealResponse: (responsePlaintext: Buffer) => Promise<Buffer>;
}

export async function openRequest(
  keypair: EnclaveEncryptionKeypair,
  wirePayload: Buffer,
  domain?: PortalDomain,
): Promise<OpenedRequest> {
  if (wirePayload.length < KEM_ENC_BYTES) {
    throw new Error('encrypted payload too short');
  }
  const enc = wirePayload.subarray(0, KEM_ENC_BYTES);
  const ciphertext = wirePayload.subarray(KEM_ENC_BYTES);
  const recipientKey: PrivateKeyHandle = { kind: 'mlkem1024-p384-private', key: keypair.privateKey };
  const recipientCtx = await suite().createRecipientContext({
    recipientKey: recipientKey as unknown as CryptoKey,
    enc: toArrayBuffer(enc),
  });
  const plaintext = await recipientCtx.open(toArrayBuffer(ciphertext), toArrayBuffer(aadFor(domain)));
  const responseKeyBytes = Buffer.from(await recipientCtx.export(RESPONSE_EXPORT_LABEL, RESPONSE_KEY_BYTES));
  return {
    innerPlaintext: Buffer.from(plaintext),
    sealResponse: responsePlaintext => sealResponseWithKey(responseKeyBytes, responsePlaintext),
  };
}

// The response is a single AEAD message keyed by an HPKE-exported secret; the export is unique
// to this HPKE context (which is unique to this request's enc), so a fixed-zero nonce is safe.
const RESPONSE_NONCE = new Uint8Array(12);

async function sealResponseWithKey(rawKey: Buffer, plaintext: Buffer): Promise<Buffer> {
  const aeadCtx = suite().aead.createEncryptionContext(toArrayBuffer(rawKey));
  const ct = await aeadCtx.seal(RESPONSE_NONCE, toArrayBuffer(plaintext), RESPONSE_AAD);
  return Buffer.from(ct);
}

async function openResponseWithKey(rawKey: Buffer, ciphertext: Buffer): Promise<Buffer> {
  const aeadCtx = suite().aead.createEncryptionContext(toArrayBuffer(rawKey));
  const pt = await aeadCtx.open(RESPONSE_NONCE, toArrayBuffer(ciphertext), RESPONSE_AAD);
  return Buffer.from(pt);
}

// Defensively copies the input.
function toArrayBuffer(buf: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(buf.byteLength);
  new Uint8Array(out).set(buf);
  return out;
}

// Re-export so callers don't need to import @hpke/* directly when they just want to detect a
// ciphertext-corruption error vs a real I/O error.
export { OpenError, SealError } from '@hpke/core';
