import { type NoteSignature, P384PublicKey, noteSignatureFromP1363 } from '@oxide/oxide-lib-tee/p384.js';

import { type KeyObject, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';

import type { SignatureBudget } from './signature_budget.js';

/** Generate a fresh P-384 note signing key. OpenSSL holds the key and does the signing math in constant time. */
export function generateNoteSigningKey(): KeyObject {
  return generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey;
}

export function noteSigningPublicKey(privateKey: KeyObject): P384PublicKey {
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  return P384PublicKey.fromBytes(Buffer.concat([Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]));
}

/**
 * Signs notes and withdrawals with ECDSA P-384 over SHA-384 of the encoded signed data. Each signature consumes one
 * unit of the enclave's shared signature budget.
 */
export class P384NoteSigner {
  public readonly publicKey: P384PublicKey;

  constructor(
    private readonly privateKey: KeyObject,
    private readonly budget: SignatureBudget,
  ) {
    this.publicKey = noteSigningPublicKey(privateKey);
  }

  sign(message: Buffer): NoteSignature {
    this.budget.consume();
    return noteSignatureFromP1363(sign('sha384', message, { key: this.privateKey, dsaEncoding: 'ieee-p1363' }));
  }
}
