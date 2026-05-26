// HPKE wrapper for E2E encryption between client and enclave.
//
// Suite: DHKEM(P-256, HKDF-SHA256) + HKDF-SHA256 + AES-128-GCM (RFC 9180), mode_base. All three
// primitives route through Node's WebCrypto (OpenSSL), so secret-dependent operations stay out of
// V8 — important against an adversary with timing observability of the enclave process.
// The client encrypts the request to the enclave's static P-256 pubkey (which is committed in
// the attestation user_data, so a tampered key is detected before any traffic is sent). The
// response uses an exporter-derived AEAD key from the same HPKE context — both sides derive it
// independently, so the operator can't read it either.
//
// One round-trip per HPKE context: per-request ephemeral sender keys give per-request forward
// secrecy. The response key is fresh too (it depends on the per-request encapsulation), so
// using a fixed-zero nonce for the single response is safe.
import { Buffer32 } from '@aztec/foundation/buffer';

import {
  Aes128Gcm,
  type CipherSuite,
  CipherSuite as CipherSuiteImpl,
  DhkemP256HkdfSha256,
  HkdfSha256,
} from '@hpke/core';

const REQUEST_AAD = new TextEncoder().encode('oxide-tee/v1/req');
const RESPONSE_EXPORT_LABEL = new TextEncoder().encode('oxide-tee/v1/response');
const RESPONSE_AAD = new TextEncoder().encode('oxide-tee/v1/resp');
// AES-128-GCM key size.
const RESPONSE_KEY_BYTES = 16;
// DHKEM(P-256) Npk = Nenc = 65 (uncompressed SEC1: 0x04 || X(32) || Y(32)).
const KEM_PUBKEY_BYTES = 65;
// SEC1 uncompressed-point prefix byte.
const SEC1_UNCOMPRESSED_PREFIX = 0x04;

let cachedSuite: CipherSuite | undefined;

function suite(): CipherSuite {
  if (!cachedSuite) {
    cachedSuite = new CipherSuiteImpl({
      kem: new DhkemP256HkdfSha256(),
      kdf: new HkdfSha256(),
      aead: new Aes128Gcm(),
    });
  }
  return cachedSuite;
}

/** Raw P-256 public key, split into its big-endian affine coordinates. Mirrors the on-chain
 *  `(encPubKeyX, encPubKeyY)` pair the TEE binding stores and what attestation `user_data`
 *  commits to. The 65-byte uncompressed SEC1 form HPKE consumes is reassembled inside this
 *  module (`assembleSec1Uncompressed`). */
export interface P256PublicKey {
  x: Buffer32;
  y: Buffer32;
}

/** P-256 keypair held by the enclave for the lifetime of the process. */
export interface EnclaveEncryptionKeypair {
  /** P-256 public key as `(X, Y)` — what gets committed into attestation user_data. */
  publicKey: P256PublicKey;
  /** Opaque private key handle — never serialized, lives only in this process. */
  privateKey: CryptoKey;
}

/** Assemble a P-256 `(X, Y)` pair into the 65-byte uncompressed SEC1 encoding `0x04 || X || Y`
 *  that DHKEM(P-256) consumes when (de)serializing public keys. */
export function assembleSec1Uncompressed(pubKey: P256PublicKey): Buffer {
  return Buffer.concat([Buffer.from([SEC1_UNCOMPRESSED_PREFIX]), pubKey.x.toBuffer(), pubKey.y.toBuffer()]);
}

/** Inverse of `assembleSec1Uncompressed`: split a 65-byte uncompressed SEC1 encoding back into
 *  `(X, Y)`. Throws if the input is the wrong length or missing the `0x04` prefix. */
export function splitSec1Uncompressed(sec1: Buffer): P256PublicKey {
  if (sec1.length !== KEM_PUBKEY_BYTES) {
    throw new Error(`expected ${KEM_PUBKEY_BYTES}-byte uncompressed SEC1 point, got ${sec1.length}`);
  }
  if (sec1[0] !== SEC1_UNCOMPRESSED_PREFIX) {
    throw new Error(`expected SEC1 uncompressed prefix 0x04, got 0x${sec1[0].toString(16)}`);
  }
  return {
    x: Buffer32.fromBuffer(sec1.subarray(1, 33)),
    y: Buffer32.fromBuffer(sec1.subarray(33, 65)),
  };
}

/** Generate a fresh P-256 keypair for the enclave. */
export async function generateEncryptionKeypair(): Promise<EnclaveEncryptionKeypair> {
  const kp = await suite().kem.generateKeyPair();
  const rawPub = Buffer.from(await suite().kem.serializePublicKey(kp.publicKey));
  return { publicKey: splitSec1Uncompressed(rawPub), privateKey: kp.privateKey };
}

/** Output of `sealRequest`. Caller frames `wirePayload` and sends it; on response, calls `openResponse`. */
export interface SealedRequest {
  wirePayload: Buffer;
  openResponse: (responseCiphertext: Buffer) => Promise<Buffer>;
}

/**
 * Client side: seal an inner JSON-RPC request to the enclave's pubkey.
 * Wire layout: [enc (65 bytes) ‖ AEAD ciphertext+tag].
 */
export async function sealRequest(recipientPublicKey: P256PublicKey, plaintext: Buffer): Promise<SealedRequest> {
  const recipientSec1 = assembleSec1Uncompressed(recipientPublicKey);
  const recipient = await suite().kem.deserializePublicKey(toArrayBuffer(recipientSec1));
  const senderCtx = await suite().createSenderContext({ recipientPublicKey: recipient });
  const ciphertext = await senderCtx.seal(toArrayBuffer(plaintext), REQUEST_AAD);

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
  sealResponse: (responsePlaintext: Buffer) => Promise<Buffer>;
}

/** Enclave side: open the wire payload, return inner plaintext + a sealer for the response. */
export async function openRequest(keypair: EnclaveEncryptionKeypair, wirePayload: Buffer): Promise<OpenedRequest> {
  if (wirePayload.length < KEM_PUBKEY_BYTES) {
    throw new Error('encrypted payload too short');
  }
  const enc = wirePayload.subarray(0, KEM_PUBKEY_BYTES);
  const ciphertext = wirePayload.subarray(KEM_PUBKEY_BYTES);
  const recipientCtx = await suite().createRecipientContext({
    recipientKey: keypair.privateKey,
    enc: toArrayBuffer(enc),
  });
  const plaintext = await recipientCtx.open(toArrayBuffer(ciphertext), REQUEST_AAD);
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

// Web Crypto wants a plain `ArrayBuffer` view in some Node versions. We also unconditionally
// copy here: this function carries key material and plaintext, and the saved memcpy isn't worth
// the aliasing risk of handing out the caller's backing store.
function toArrayBuffer(buf: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(buf.byteLength);
  new Uint8Array(out).set(buf);
  return out;
}

// Re-export so callers don't need to import @hpke/* directly when they just want to detect a
// ciphertext-corruption error vs a real I/O error.
export { OpenError, SealError } from '@hpke/core';
