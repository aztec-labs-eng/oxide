// The enclave's LMS public key and the signature format that `OxidePortal` reads. The enclave signs all its
// operations with one LMS key: LMS_SHA256_M24_H20 with LMOTS_SHA256_N24_W4 (RFC 8554, RFC 9858).
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { keccak256 } from '@aztec-labs/foundation/crypto/keccak';
import { isHex } from '@aztec-labs/foundation/string';

import { z } from 'zod';

/** RFC 9858 type code of LMS_SHA256_M24_H20. */
export const TEE_LMS_TYPE = 0x0000000d;
/** RFC 9858 type code of LMOTS_SHA256_N24_W4. */
export const TEE_LMOTS_TYPE = 0x00000007;
export const LMS_IDENTIFIER_LENGTH = 16;
export const LMS_ROOT_LENGTH = 24;
/** Length of an LMS_SHA256_M24_H20 / LMOTS_SHA256_N24_W4 signature. */
export const LMS_SIGNATURE_LENGTH = 1740;

function fromHex(hex: string): Buffer {
  return Buffer.from(hex.replace(/^0x/, ''), 'hex');
}

/**
 * The LMS public key of an enclave, `u32(LMS type) || u32(LM-OTS type) || I || T[1]` (48 bytes). Its keccak-256 hash
 * is the TEE id in `TeeRegistry`.
 */
export class TeePublicKey {
  static readonly SIZE = 8 + LMS_IDENTIFIER_LENGTH + LMS_ROOT_LENGTH;

  constructor(
    /** The key identifier `I`. */
    public readonly identifier: Buffer,
    /** The tree root `T[1]`. */
    public readonly root: Buffer,
  ) {
    if (identifier.length !== LMS_IDENTIFIER_LENGTH || root.length !== LMS_ROOT_LENGTH) {
      throw new Error(`LMS key identifier must be ${LMS_IDENTIFIER_LENGTH} bytes and root ${LMS_ROOT_LENGTH} bytes`);
    }
  }

  static fromBuffer(encoded: Buffer): TeePublicKey {
    if (encoded.length !== TeePublicKey.SIZE) {
      throw new Error(`LMS public key must be ${TeePublicKey.SIZE} bytes, got ${encoded.length}`);
    }
    if (encoded.readUInt32BE(0) !== TEE_LMS_TYPE || encoded.readUInt32BE(4) !== TEE_LMOTS_TYPE) {
      throw new Error('LMS public key has an unsupported parameter set');
    }
    return new TeePublicKey(Buffer.from(encoded.subarray(8, 24)), Buffer.from(encoded.subarray(24)));
  }

  static fromString(hex: string): TeePublicKey {
    return TeePublicKey.fromBuffer(fromHex(hex));
  }

  toBuffer(): Buffer {
    const types = Buffer.alloc(8);
    types.writeUInt32BE(TEE_LMS_TYPE, 0);
    types.writeUInt32BE(TEE_LMOTS_TYPE, 4);
    return Buffer.concat([types, this.identifier, this.root]);
  }

  /** The TEE id: the keccak-256 hash of the encoded key. */
  teeId(): Buffer32 {
    return Buffer32.fromBuffer(keccak256(this.toBuffer()));
  }

  equals(other: TeePublicKey): boolean {
    return this.toBuffer().equals(other.toBuffer());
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
      .refine(isHex, 'Not a valid hex string')
      .transform(s => TeePublicKey.fromString(s));
  }
}

/**
 * An enclave signature that `OxidePortal` checks: the key identifier `I` (16 bytes), then the LMS signature
 * (1,740 bytes). The portal computes the tree root from the signature, rebuilds the key from `I` and the root, and
 * requires that `TeeRegistry` registered the key.
 */
export class TeeL1Signature {
  static readonly SIZE = LMS_IDENTIFIER_LENGTH + LMS_SIGNATURE_LENGTH;

  constructor(public readonly buffer: Buffer) {
    if (buffer.length !== TeeL1Signature.SIZE) {
      throw new Error(`TEE L1 signature must be ${TeeL1Signature.SIZE} bytes, got ${buffer.length}`);
    }
  }

  static fromParts(identifier: Buffer, lmsSignature: Buffer): TeeL1Signature {
    return new TeeL1Signature(Buffer.concat([identifier, lmsSignature]));
  }

  static fromString(hex: string): TeeL1Signature {
    return new TeeL1Signature(fromHex(hex));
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
      .transform(s => TeeL1Signature.fromString(s));
  }
}
