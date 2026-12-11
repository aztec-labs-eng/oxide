// HPKE wrapper for E2E encryption between client and enclave.
//
// Suite: DHKEM(P-384, HKDF-SHA384) + HKDF-SHA384 + AES-256-GCM (RFC 9180), mode_base.
//
// One round-trip per HPKE context: per-request ephemeral sender keys give per-request forward
// secrecy. The response key is fresh too (it depends on the per-request encapsulation), so
// using a fixed-zero nonce for the single response is safe.
import {
  Aes256Gcm,
  type CipherSuite,
  CipherSuite as CipherSuiteImpl,
  DhkemP384HkdfSha384,
  HkdfSha384,
} from '@hpke/core';

import type { PortalDomain } from './types.js';

const REQUEST_AAD_WITHOUT_DOMAIN = new TextEncoder().encode('oxide-tee/v1/req');
const REQUEST_AAD_WITH_DOMAIN_PREFIX = new TextEncoder().encode('oxide-tee/v1/req-domain');
const RESPONSE_EXPORT_LABEL = new TextEncoder().encode('oxide-tee/v1/response');
const RESPONSE_AAD = new TextEncoder().encode('oxide-tee/v1/resp');
// AES-256-GCM key size.
const RESPONSE_KEY_BYTES = 32;
// DHKEM(P-384) Npk = Nenc = 97 (uncompressed SEC1: 0x04 || X(48) || Y(48)).
const KEM_PUBKEY_BYTES = 97;
// SEC1 uncompressed-point prefix byte.
const SEC1_UNCOMPRESSED_PREFIX = 0x04;

let cachedSuite: CipherSuite | undefined;

function suite(): CipherSuite {
  if (!cachedSuite) {
    cachedSuite = new CipherSuiteImpl({
      kem: new DhkemP384HkdfSha384(),
      kdf: new HkdfSha384(),
      aead: new Aes256Gcm(),
    });
  }
  return cachedSuite;
}

/**
 * The enclave's HPKE public key, in the KEM's `SerializePublicKey` encoding (RFC 9180). For DHKEM(P-384) this is the
 * 97-byte uncompressed SEC1 point. The same bytes are the encryption key in attestation `user_data` and in
 * `TeeRegistry`.
 */
export class EncryptionPublicKey {
  private constructor(public readonly bytes: Buffer) {}

  static fromBytes(bytes: Buffer): EncryptionPublicKey {
    if (bytes.length !== KEM_PUBKEY_BYTES) {
      throw new Error(`expected ${KEM_PUBKEY_BYTES}-byte uncompressed SEC1 point, got ${bytes.length}`);
    }
    if (bytes[0] !== SEC1_UNCOMPRESSED_PREFIX) {
      throw new Error(`expected SEC1 uncompressed prefix 0x04, got 0x${bytes[0].toString(16)}`);
    }
    return new EncryptionPublicKey(Buffer.from(bytes));
  }

  equals(other: EncryptionPublicKey): boolean {
    return this.bytes.equals(other.bytes);
  }
}

/** HPKE keypair held by the enclave for the lifetime of the process. */
export interface EnclaveEncryptionKeypair {
  /** The public key that gets committed into attestation user_data. */
  publicKey: EncryptionPublicKey;
  /** Opaque private key handle — never serialized, lives only in this process. */
  privateKey: CryptoKey;
}

/** Generate a fresh HPKE keypair for the enclave. */
export async function generateEncryptionKeypair(): Promise<EnclaveEncryptionKeypair> {
  const kp = await suite().kem.generateKeyPair();
  const rawPub = Buffer.from(await suite().kem.serializePublicKey(kp.publicKey));
  return { publicKey: EncryptionPublicKey.fromBytes(rawPub), privateKey: kp.privateKey };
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
 * Client side: seal an inner JSON-RPC request to the enclave's pubkey. Wire layout: [enc (97 bytes) ‖ AEAD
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
  if (enc.length !== KEM_PUBKEY_BYTES) {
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
  if (wirePayload.length < KEM_PUBKEY_BYTES) {
    throw new Error('encrypted payload too short');
  }
  const enc = wirePayload.subarray(0, KEM_PUBKEY_BYTES);
  const ciphertext = wirePayload.subarray(KEM_PUBKEY_BYTES);
  const recipientCtx = await suite().createRecipientContext({
    recipientKey: keypair.privateKey,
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
