// HPKE wrapper for E2E encryption between client and enclave.
//
// Suite: MLKEM1024-P384 (0x0051, draft-ietf-hpke-pq) + HKDF-SHA384 + AES-256-GCM (RFC 9180), mode_base. A request
// stays confidential while either ML-KEM-1024 or P-384 holds, so a recorded request cannot be decrypted later by a
// quantum computer.
//
// One round-trip per HPKE context: per-request ephemeral sender keys give per-request forward
// secrecy. The response key is fresh too (it depends on the per-request encapsulation), so
// using a fixed-zero nonce for the single response is safe.
//
// The enclave generates its key and decapsulates with the runtime's native MLKEM1024-P384, so its secret key stays out
// of JS arithmetic. Clients seal through `@oxide/oxide-lib/encryption.js`, which supplies a KEM that runs in every
// browser.
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import { isHex } from '@aztec-labs/foundation/string';

import * as HPKE from 'hpke';
import { z } from 'zod';

import type { PortalDomain } from './types.js';

const REQUEST_AAD_WITHOUT_DOMAIN = new TextEncoder().encode('oxide-tee/v2/req');
const REQUEST_AAD_WITH_DOMAIN_PREFIX = new TextEncoder().encode('oxide-tee/v2/req-domain');
const RESPONSE_EXPORT_LABEL = new TextEncoder().encode('oxide-tee/v2/response');
const RESPONSE_AAD = new TextEncoder().encode('oxide-tee/v2/resp');
// AES-256-GCM key size.
const RESPONSE_KEY_BYTES = 32;
// MLKEM1024-P384 Nenc: the ML-KEM-1024 ciphertext, then the uncompressed P-384 point.
const KEM_ENC_BYTES = 1665;

/** The HPKE suite of the request channel, with the given implementation of MLKEM1024-P384. */
function suite(kem: HPKE.KEMFactory): HPKE.CipherSuite {
  return new HPKE.CipherSuite(kem, HPKE.KDF_HKDF_SHA384, HPKE.AEAD_AES_256_GCM);
}

let nativeSuite: HPKE.CipherSuite | undefined;

/** The suite with the runtime's native MLKEM1024-P384. It never falls back to a JS implementation. */
function enclaveSuite(): HPKE.CipherSuite {
  nativeSuite ??= suite(HPKE.KEM_MLKEM1024_P384);
  return nativeSuite;
}

/**
 * The enclave's MLKEM1024-P384 public key (1665 bytes): the ML-KEM-1024 encapsulation key, then the uncompressed
 * P-384 point. `user_data` and `TeeRegistry` commit to its SHA-256 hash.
 */
export class EncryptionPublicKey {
  static readonly SIZE = 1665;

  constructor(public readonly buffer: Buffer) {
    if (buffer.length !== EncryptionPublicKey.SIZE) {
      throw new Error(`encryption public key must be ${EncryptionPublicKey.SIZE} bytes, got ${buffer.length}`);
    }
  }

  static fromBuffer(buffer: Uint8Array): EncryptionPublicKey {
    return new EncryptionPublicKey(Buffer.from(buffer));
  }

  static fromString(hex: string): EncryptionPublicKey {
    const digits = hex.replace(/^0x/, '');
    // Buffer.from drops an unpaired last digit, so check the length first.
    if (digits.length !== EncryptionPublicKey.SIZE * 2) {
      throw new Error(`encryption public key must be ${EncryptionPublicKey.SIZE * 2} hex digits, got ${digits.length}`);
    }
    return EncryptionPublicKey.fromBuffer(Buffer.from(digits, 'hex'));
  }

  toBuffer(): Buffer {
    return this.buffer;
  }

  /** The SHA-256 hash of the key, which `user_data` and `TeeRegistry` commit to. */
  hash(): Buffer32 {
    return Buffer32.fromBuffer(sha256(this.buffer));
  }

  equals(other: EncryptionPublicKey): boolean {
    return this.buffer.equals(other.buffer);
  }

  toString(): `0x${string}` {
    return `0x${this.buffer.toString('hex')}`;
  }

  toJSON(): string {
    return this.toString();
  }

  static get schema() {
    return z
      .string()
      .refine(isHex, 'Not a valid hex string')
      .transform(s => EncryptionPublicKey.fromString(s));
  }
}

/** The enclave's encryption keypair, held for the lifetime of the process. */
export interface EnclaveEncryptionKeypair {
  /** What gets committed into attestation user_data. */
  publicKey: EncryptionPublicKey;
  /** Native, non-extractable private key handle. It is never serialized and lives only in this process. */
  privateKey: CryptoKey;
}

/** Generate a fresh keypair for the enclave with the runtime's native MLKEM1024-P384. */
export async function generateEncryptionKeypair(): Promise<EnclaveEncryptionKeypair> {
  const kp = await enclaveSuite().GenerateKeyPair(false);
  // Workers get the private key through a structured clone, which only a native CryptoKey survives.
  if (!(kp.privateKey instanceof CryptoKey)) {
    throw new Error(`Node ${process.version} has no native MLKEM1024-P384; the enclave needs Node 24.22 or later`);
  }
  return {
    publicKey: EncryptionPublicKey.fromBuffer(await enclaveSuite().SerializePublicKey(kp.publicKey)),
    privateKey: kp.privateKey,
  };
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

/** Output of `sealRequestWith`. Caller frames `wirePayload` and sends it; on response, calls `openResponse`. */
export interface SealedRequest {
  wirePayload: Buffer;
  openResponse: (responseCiphertext: Buffer) => Promise<Buffer>;
}

/**
 * Client side: seal an inner JSON-RPC request to the enclave's public key with the given implementation of
 * MLKEM1024-P384. Wire layout: [enc (1665 bytes) ‖ AEAD ciphertext+tag]. A `domain`, when given, must also travel in
 * plaintext with the payload.
 */
export async function sealRequestWith(
  kem: HPKE.KEMFactory,
  recipientPublicKey: EncryptionPublicKey,
  plaintext: Buffer,
  domain?: PortalDomain,
): Promise<SealedRequest> {
  const sender = suite(kem);
  const recipient = await sender.DeserializePublicKey(recipientPublicKey.toBuffer());
  const { encapsulatedSecret, ctx } = await sender.SetupSender(recipient);
  const ciphertext = await ctx.Seal(plaintext, aadFor(domain));

  if (encapsulatedSecret.length !== KEM_ENC_BYTES) {
    throw new Error(`unexpected KEM enc size: ${encapsulatedSecret.length}`);
  }
  const wirePayload = Buffer.concat([encapsulatedSecret, ciphertext]);

  const responseKeyBytes = await ctx.Export(RESPONSE_EXPORT_LABEL, RESPONSE_KEY_BYTES);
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
  const recipientCtx = await enclaveSuite().SetupRecipient(keypair.privateKey, enc);
  const plaintext = await recipientCtx.Open(ciphertext, aadFor(domain));
  const responseKeyBytes = await recipientCtx.Export(RESPONSE_EXPORT_LABEL, RESPONSE_KEY_BYTES);
  return {
    innerPlaintext: Buffer.from(plaintext),
    sealResponse: responsePlaintext => sealResponseWithKey(responseKeyBytes, responsePlaintext),
  };
}

// The response is a single AEAD message keyed by an HPKE-exported secret; the export is unique
// to this HPKE context (which is unique to this request's enc), so a fixed-zero nonce is safe.
const RESPONSE_NONCE = new Uint8Array(12);

async function sealResponseWithKey(rawKey: Uint8Array, plaintext: Buffer): Promise<Buffer> {
  return Buffer.from(await HPKE.AEAD_AES_256_GCM().Seal(rawKey, RESPONSE_NONCE, RESPONSE_AAD, plaintext));
}

async function openResponseWithKey(rawKey: Uint8Array, ciphertext: Buffer): Promise<Buffer> {
  return Buffer.from(await HPKE.AEAD_AES_256_GCM().Open(rawKey, RESPONSE_NONCE, RESPONSE_AAD, ciphertext));
}
