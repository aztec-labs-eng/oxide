// HPKE wrapper for E2E encryption between client and enclave.
//
// Suite: DHKEM(X25519, HKDF-SHA256) + HKDF-SHA256 + ChaCha20-Poly1305 (RFC 9180), mode_base.
// The client encrypts the request to the enclave's static X25519 pubkey (which is committed in
// the attestation user_data, so a tampered key is detected before any traffic is sent). The
// response uses an exporter-derived AEAD key from the same HPKE context — both sides derive it
// independently, so the operator can't read it either.
//
// One round-trip per HPKE context: per-request ephemeral sender keys give per-request forward
// secrecy. The response key is fresh too (it depends on the per-request encapsulation), so
// using a fixed-zero nonce for the single response is safe.
import { Chacha20Poly1305 } from '@hpke/chacha20poly1305';
import { type CipherSuite, CipherSuite as CipherSuiteImpl, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core';

const REQUEST_AAD = new TextEncoder().encode('oxide-tee/v1/req');
const RESPONSE_EXPORT_LABEL = new TextEncoder().encode('oxide-tee/v1/response');
const RESPONSE_AAD = new TextEncoder().encode('oxide-tee/v1/resp');
const RESPONSE_KEY_BYTES = 32;
const X25519_PUBKEY_BYTES = 32;

let cachedSuite: CipherSuite | undefined;

function suite(): CipherSuite {
  if (!cachedSuite) {
    cachedSuite = new CipherSuiteImpl({
      kem: new DhkemX25519HkdfSha256(),
      kdf: new HkdfSha256(),
      aead: new Chacha20Poly1305(),
    });
  }
  return cachedSuite;
}

/** Ephemeral X25519 keypair held by the enclave for the lifetime of the process. */
export interface EnclaveEncryptionKeypair {
  /** Raw 32-byte X25519 public key (the bytes committed into attestation user_data). */
  publicKey: Buffer;
  /** Opaque private key handle — never serialized, lives only in this process. */
  privateKey: CryptoKey;
}

/** Generate a fresh X25519 keypair for the enclave. Returns the raw pubkey + opaque sk handle. */
export async function generateEncryptionKeypair(): Promise<EnclaveEncryptionKeypair> {
  const kp = await suite().kem.generateKeyPair();
  const rawPub = await suite().kem.serializePublicKey(kp.publicKey);
  return { publicKey: Buffer.from(rawPub), privateKey: kp.privateKey };
}

/** Output of `sealRequest`. Caller frames `wirePayload` and sends it; on response, calls `openResponse`. */
export interface SealedRequest {
  wirePayload: Buffer;
  openResponse: (responseCiphertext: Buffer) => Promise<Buffer>;
}

/**
 * Client side: seal an inner JSON-RPC request to the enclave's pubkey.
 * Wire layout: [enc (32 bytes) ‖ AEAD ciphertext+tag].
 */
export async function sealRequest(recipientPublicKey: Buffer, plaintext: Buffer): Promise<SealedRequest> {
  if (recipientPublicKey.length !== X25519_PUBKEY_BYTES) {
    throw new Error(`expected ${X25519_PUBKEY_BYTES}-byte X25519 pubkey, got ${recipientPublicKey.length}`);
  }
  const recipient = await suite().kem.deserializePublicKey(toArrayBuffer(recipientPublicKey));
  const sender = await suite().createSenderContext({ recipientPublicKey: recipient });
  const ct = await sender.seal(toArrayBuffer(plaintext), REQUEST_AAD);

  const enc = Buffer.from(sender.enc);
  if (enc.length !== X25519_PUBKEY_BYTES) {
    throw new Error(`unexpected KEM enc size: ${enc.length}`);
  }
  const wirePayload = Buffer.concat([enc, Buffer.from(ct)]);

  const responseKeyBytes = Buffer.from(await sender.export(RESPONSE_EXPORT_LABEL, RESPONSE_KEY_BYTES));
  return {
    wirePayload,
    openResponse: ct => openResponseWithKey(responseKeyBytes, ct),
  };
}

/** Output of `openRequest`. Dispatcher uses `innerPlaintext` to handle, then `sealResponse` to encode. */
export interface OpenedRequest {
  innerPlaintext: Buffer;
  sealResponse: (innerPlaintext: Buffer) => Promise<Buffer>;
}

/** Enclave side: open the wire payload, return inner plaintext + a sealer for the response. */
export async function openRequest(keypair: EnclaveEncryptionKeypair, wirePayload: Buffer): Promise<OpenedRequest> {
  if (wirePayload.length < X25519_PUBKEY_BYTES) {
    throw new Error('encrypted payload too short');
  }
  const enc = wirePayload.subarray(0, X25519_PUBKEY_BYTES);
  const ct = wirePayload.subarray(X25519_PUBKEY_BYTES);
  const recipient = await suite().createRecipientContext({
    recipientKey: keypair.privateKey,
    enc: toArrayBuffer(enc),
  });
  const pt = await recipient.open(toArrayBuffer(ct), REQUEST_AAD);
  const responseKeyBytes = Buffer.from(await recipient.export(RESPONSE_EXPORT_LABEL, RESPONSE_KEY_BYTES));
  return {
    innerPlaintext: Buffer.from(pt),
    sealResponse: pt => sealResponseWithKey(responseKeyBytes, pt),
  };
}

// The response is a single AEAD message keyed by an HPKE-exported secret; the export is unique
// to this HPKE context (which is unique to this request's enc), so a fixed-zero nonce is safe.
const RESPONSE_NONCE = new Uint8Array(12);

async function sealResponseWithKey(rawKey: Buffer, plaintext: Buffer): Promise<Buffer> {
  const aead = suite().aead.createEncryptionContext(toArrayBuffer(rawKey));
  const ct = await aead.seal(RESPONSE_NONCE, toArrayBuffer(plaintext), RESPONSE_AAD);
  return Buffer.from(ct);
}

async function openResponseWithKey(rawKey: Buffer, ciphertext: Buffer): Promise<Buffer> {
  const aead = suite().aead.createEncryptionContext(toArrayBuffer(rawKey));
  const pt = await aead.open(RESPONSE_NONCE, toArrayBuffer(ciphertext), RESPONSE_AAD);
  return Buffer.from(pt);
}

// Avoid passing SharedArrayBuffer-backed buffers to Web Crypto, which insists on a plain
// ArrayBuffer view in some Node versions.
function toArrayBuffer(buf: Uint8Array): ArrayBuffer {
  if (buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength && buf.buffer instanceof ArrayBuffer) {
    return buf.buffer;
  }
  const out = new ArrayBuffer(buf.byteLength);
  new Uint8Array(out).set(buf);
  return out;
}

// Re-export so callers don't need to import @hpke/* directly when they just want to detect a
// ciphertext-corruption error vs a real I/O error.
export { OpenError, SealError } from '@hpke/core';
