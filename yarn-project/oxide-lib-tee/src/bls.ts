import { keccak256 } from '@aztec-labs/foundation/crypto/keccak';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { schemas, zodFor } from '@aztec-labs/foundation/schemas';

import { bls12_381 as bls12381 } from '@noble/curves/bls12-381';
import { z } from 'zod';

/**
 * BLS12-381 in the min-sig form: the public key is in G2 and the signature is in G1. Points use the uncompressed
 * big-endian zcash encoding: G1 is `x || y`, G2 is `x.c1 || x.c0 || y.c1 || y.c0`, with 48 bytes for each coordinate.
 * The L1 verifier (`BlsSignatureLib.sol`) and the Noir verifier (`bls12_381_verify`) use the same encoding and DST.
 */
export const BLS_PUBLIC_KEY_LENGTH = 192;
export const BLS_SIGNATURE_LENGTH = 96;
export const BLS_SIGNATURE_DST = 'BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_';

/** Number of 16-byte limbs that carry a BLS public key in Noir. */
export const BLS_PUBLIC_KEY_LIMBS = BLS_PUBLIC_KEY_LENGTH / 16;
/** Number of 16-byte limbs that carry a BLS signature in Noir. */
export const BLS_SIGNATURE_LIMBS = BLS_SIGNATURE_LENGTH / 16;

const sigs = bls12381.shortSignatures;

function toLimbs(bytes: Buffer): Fr[] {
  const limbs: Fr[] = [];
  for (let i = 0; i < bytes.length; i += 16) {
    limbs.push(Fr.fromBuffer(Buffer.concat([Buffer.alloc(16), bytes.subarray(i, i + 16)])));
  }
  return limbs;
}

function fromLimbs(limbs: Fr[], length: number): Buffer {
  if (limbs.length * 16 !== length) {
    throw new Error(`Expected ${length / 16} limbs, got ${limbs.length}`);
  }
  return Buffer.concat(
    limbs.map(limb => {
      if (limb.toBigInt() >= 1n << 128n) {
        throw new Error('BLS limb does not fit in 128 bits');
      }
      return limb.toBuffer().subarray(16, 32);
    }),
  );
}

/** A BLS12-381 G2 public key of an enclave. */
export class BlsPublicKey {
  constructor(public readonly buffer: Buffer) {
    if (buffer.length !== BLS_PUBLIC_KEY_LENGTH) {
      throw new Error(`BLS public key must be ${BLS_PUBLIC_KEY_LENGTH} bytes, got ${buffer.length}`);
    }
  }

  static fromString(hex: string): BlsPublicKey {
    return new BlsPublicKey(Buffer.from(hex.replace(/^0x/, ''), 'hex'));
  }

  static fromLimbs(limbs: Fr[]): BlsPublicKey {
    return new BlsPublicKey(fromLimbs(limbs, BLS_PUBLIC_KEY_LENGTH));
  }

  static fromSecretKey(secretKey: Buffer): BlsPublicKey {
    return new BlsPublicKey(Buffer.from(sigs.getPublicKey(secretKey).toBytes(false)));
  }

  toBuffer(): Buffer {
    return this.buffer;
  }

  toString(): `0x${string}` {
    return `0x${this.buffer.toString('hex')}`;
  }

  toJSON(): string {
    return this.toString();
  }

  /** The key as 12 big-endian 16-byte limbs, in the order that Noir reads them. */
  toLimbs(): Fr[] {
    return toLimbs(this.buffer);
  }

  equals(other: BlsPublicKey): boolean {
    return this.buffer.equals(other.buffer);
  }

  /** The L1 identity of the enclave. Mirrors `BlsSignatureLib.teeAddress`: the low 20 bytes of `keccak256(pubKey)`. */
  toEthAddress(): EthAddress {
    return new EthAddress(keccak256(this.buffer).subarray(12));
  }

  static get schema() {
    return z
      .string()
      .regex(/^0x[0-9a-fA-F]{384}$/)
      .transform(BlsPublicKey.fromString);
  }
}

/**
 * The signature that L1 checks: the signer's public key followed by the G1 signature. BLS cannot recover a signer
 * from a signature, so the public key travels with it. L1 takes `keccak256(pubKey)` as the signer and checks that
 * the `TeeRegistry` registered it.
 */
export class BlsTeeSignature {
  constructor(
    public readonly publicKey: BlsPublicKey,
    public readonly signature: Buffer,
  ) {
    if (signature.length !== BLS_SIGNATURE_LENGTH) {
      throw new Error(`BLS signature must be ${BLS_SIGNATURE_LENGTH} bytes, got ${signature.length}`);
    }
  }

  static fromBuffer(buf: Buffer): BlsTeeSignature {
    if (buf.length !== BLS_PUBLIC_KEY_LENGTH + BLS_SIGNATURE_LENGTH) {
      throw new Error(`BLS TEE signature must be ${BLS_PUBLIC_KEY_LENGTH + BLS_SIGNATURE_LENGTH} bytes`);
    }
    return new BlsTeeSignature(
      new BlsPublicKey(buf.subarray(0, BLS_PUBLIC_KEY_LENGTH)),
      buf.subarray(BLS_PUBLIC_KEY_LENGTH),
    );
  }

  static fromString(hex: string): BlsTeeSignature {
    return BlsTeeSignature.fromBuffer(Buffer.from(hex.replace(/^0x/, ''), 'hex'));
  }

  toBuffer(): Buffer {
    return Buffer.concat([this.publicKey.buffer, this.signature]);
  }

  toString(): `0x${string}` {
    return `0x${this.toBuffer().toString('hex')}`;
  }

  toJSON(): string {
    return this.toString();
  }

  static get schema() {
    return z
      .string()
      .regex(/^0x[0-9a-fA-F]{576}$/)
      .transform(BlsTeeSignature.fromString);
  }
}

/**
 * A BLS signature in the shape that the L2 contract reads: six big-endian 16-byte limbs of the uncompressed G1
 * point. Each limb is an `Fr` below 2^128, so it serialises into one Noir `u128`.
 */
export interface BlsNoteSignature {
  limbs: Fr[];
}

export const BlsNoteSignatureSchema = zodFor<BlsNoteSignature>()(
  z.object({
    limbs: z
      .array(schemas.Fr)
      .refine(limbs => limbs.length === BLS_SIGNATURE_LIMBS, `limbs must have ${BLS_SIGNATURE_LIMBS} entries`),
  }),
);

export const ZERO_BLS_NOTE_SIGNATURE: BlsNoteSignature = {
  limbs: Array.from({ length: BLS_SIGNATURE_LIMBS }, () => Fr.ZERO),
};

export function blsNoteSignatureFromBytes(signature: Buffer): BlsNoteSignature {
  if (signature.length !== BLS_SIGNATURE_LENGTH) {
    throw new Error(`BLS signature must be ${BLS_SIGNATURE_LENGTH} bytes, got ${signature.length}`);
  }
  return { limbs: toLimbs(signature) };
}

export function blsNoteSignatureToBytes(signature: BlsNoteSignature): Buffer {
  return fromLimbs(signature.limbs, BLS_SIGNATURE_LENGTH);
}

/** Sign a 32-byte message. Pure JavaScript: see `tee-enclave/src/bls_signer.ts` for the side-channel caveat. */
export function blsSign(secretKey: Buffer, message: Buffer): Buffer {
  return Buffer.from(sigs.sign(sigs.hash(message, BLS_SIGNATURE_DST), secretKey).toBytes(false));
}

/** Verify a signature over a 32-byte message. Returns false on any malformed input. */
export function blsVerify(signature: Buffer, message: Buffer, publicKey: BlsPublicKey): boolean {
  try {
    return sigs.verify(signature, sigs.hash(message, BLS_SIGNATURE_DST), publicKey.buffer);
  } catch {
    return false;
  }
}
