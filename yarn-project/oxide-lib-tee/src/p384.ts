// ECDSA P-384 (secp384r1) note signatures. The enclave signs SHA-384 over the encoded signed data. The token contract
// checks the signature in `noir-projects/p384_ecdsa`, and the enclave checks it again before it signs a spend.
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { schemas, zodFor } from '@aztec-labs/foundation/schemas';

import { createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';

/** Bytes in one P-384 coordinate or scalar. */
export const P384_ELEMENT_BYTES = 48;
/** Each coordinate or scalar travels as three 16-byte big-endian limbs, one `u128` each in Noir. */
const LIMB_BYTES = 16;
const LIMBS_PER_ELEMENT = P384_ELEMENT_BYTES / LIMB_BYTES;
/** Limbs of a public key: X then Y. Matches `TEEMetadata.pub_key` in the token contract. */
export const P384_PUBLIC_KEY_LIMBS = 2 * LIMBS_PER_ELEMENT;

/** An affine P-384 public key. Its enclave key encoding is `X || Y`, 48 bytes each, big-endian. */
export class P384PublicKey {
  private constructor(
    public readonly x: Buffer,
    public readonly y: Buffer,
  ) {}

  /** From the 96-byte `X || Y` encoding. Throws unless the point is on the curve. */
  static fromBytes(bytes: Buffer): P384PublicKey {
    if (bytes.length !== 2 * P384_ELEMENT_BYTES) {
      throw new Error(`expected a ${2 * P384_ELEMENT_BYTES}-byte P-384 public key, got ${bytes.length}`);
    }
    const key = new P384PublicKey(
      Buffer.from(bytes.subarray(0, P384_ELEMENT_BYTES)),
      Buffer.from(bytes.subarray(P384_ELEMENT_BYTES)),
    );
    // OpenSSL rejects a point that is not on the curve.
    key.toKeyObject();
    return key;
  }

  static fromLimbs(limbs: Fr[]): P384PublicKey {
    if (limbs.length !== P384_PUBLIC_KEY_LIMBS) {
      throw new Error(`expected ${P384_PUBLIC_KEY_LIMBS} P-384 public key limbs, got ${limbs.length}`);
    }
    return P384PublicKey.fromBytes(Buffer.concat(limbs.map(limbBytes)));
  }

  toBytes(): Buffer {
    return Buffer.concat([this.x, this.y]);
  }

  toLimbs(): Fr[] {
    return toLimbs(this.toBytes());
  }

  equals(other: P384PublicKey): boolean {
    return this.x.equals(other.x) && this.y.equals(other.y);
  }

  toKeyObject() {
    return createPublicKey({
      key: { kty: 'EC', crv: 'P-384', x: this.x.toString('base64url'), y: this.y.toString('base64url') },
      format: 'jwk',
    });
  }
}

/**
 * An ECDSA P-384 signature `(r, s)`, each scalar as three 16-byte big-endian limbs. Matches
 * `tee_signature::Signature { r: [u128; 3], s: [u128; 3] }` in the token contract.
 */
export interface NoteSignature {
  r: [Fr, Fr, Fr];
  s: [Fr, Fr, Fr];
}

const limbsSchema = z.tuple([schemas.Fr, schemas.Fr, schemas.Fr]);

export const NoteSignatureSchema = zodFor<NoteSignature>()(z.object({ r: limbsSchema, s: limbsSchema }));

/** A zero signature, for a capsule slot without a signature. It never verifies. */
export const ZERO_NOTE_SIGNATURE: NoteSignature = {
  r: [Fr.ZERO, Fr.ZERO, Fr.ZERO],
  s: [Fr.ZERO, Fr.ZERO, Fr.ZERO],
};

/** From the 96-byte IEEE P1363 `r || s` encoding that `node:crypto` produces. */
export function noteSignatureFromP1363(signature: Buffer): NoteSignature {
  if (signature.length !== 2 * P384_ELEMENT_BYTES) {
    throw new Error(`expected a ${2 * P384_ELEMENT_BYTES}-byte P-384 signature, got ${signature.length}`);
  }
  return {
    r: toElementLimbs(signature.subarray(0, P384_ELEMENT_BYTES)),
    s: toElementLimbs(signature.subarray(P384_ELEMENT_BYTES)),
  };
}

/** To the 96-byte IEEE P1363 `r || s` encoding. */
export function noteSignatureToP1363(signature: NoteSignature): Buffer {
  return Buffer.concat([...signature.r, ...signature.s].map(limbBytes));
}

/** The serialized fields of a note signature, in Noir order: `r` limbs, then `s` limbs. */
export function noteSignatureToFields(signature: NoteSignature): Fr[] {
  return [...signature.r, ...signature.s];
}

/** Verify a note signature over `SHA-384(message)`. Returns false for any invalid input. */
export function verifyNoteSignature(signature: NoteSignature, message: Buffer, publicKey: P384PublicKey): boolean {
  try {
    return verify(
      'sha384',
      message,
      { key: publicKey.toKeyObject(), dsaEncoding: 'ieee-p1363' },
      noteSignatureToP1363(signature),
    );
  } catch {
    return false;
  }
}

function toElementLimbs(bytes: Buffer): [Fr, Fr, Fr] {
  const [a, b, c] = toLimbs(bytes);
  return [a, b, c];
}

function toLimbs(bytes: Buffer): Fr[] {
  const limbs: Fr[] = [];
  for (let i = 0; i < bytes.length; i += LIMB_BYTES) {
    limbs.push(Fr.fromBuffer(Buffer.concat([Buffer.alloc(32 - LIMB_BYTES), bytes.subarray(i, i + LIMB_BYTES)])));
  }
  return limbs;
}

function limbBytes(limb: Fr): Buffer {
  const buf = limb.toBuffer();
  if (!buf.subarray(0, 32 - LIMB_BYTES).equals(Buffer.alloc(32 - LIMB_BYTES))) {
    throw new Error('P-384 limb must fit in 128 bits.');
  }
  return buf.subarray(32 - LIMB_BYTES);
}
