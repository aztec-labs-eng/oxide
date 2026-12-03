import { z } from 'zod';

/** Length of the LMS identifier `I` that prefixes the signature, so `OxidePortal` can rebuild the public key. */
export const LMS_IDENTIFIER_LENGTH = 16;
/** Length of an LMS_SHA256_M24_H20 / LMOTS_SHA256_N24_W4 signature. */
export const LMS_SIGNATURE_LENGTH = 1740;

/**
 * An enclave signature that `OxidePortal` checks: the LMS identifier `I` (16 bytes), then the LMS signature
 * (1,740 bytes). The portal computes the tree root from the signature, rebuilds the 48-byte public key from
 * `I` and the root, and requires that `TeeRegistry` registered that key as an enclave's L1 signing key.
 */
export class TeeL1Signature {
  static readonly SIZE = LMS_IDENTIFIER_LENGTH + LMS_SIGNATURE_LENGTH;

  constructor(public readonly buffer: Buffer) {
    if (buffer.length !== TeeL1Signature.SIZE) {
      throw new Error(`TEE L1 signature must be ${TeeL1Signature.SIZE} bytes, got ${buffer.length}`);
    }
  }

  static fromParts(identifier: Uint8Array, lmsSignature: Uint8Array): TeeL1Signature {
    return new TeeL1Signature(Buffer.concat([identifier, lmsSignature]));
  }

  static fromString(hex: string): TeeL1Signature {
    return new TeeL1Signature(Buffer.from(hex.replace(/^0x/, ''), 'hex'));
  }

  get identifier(): Buffer {
    return this.buffer.subarray(0, LMS_IDENTIFIER_LENGTH);
  }

  get lmsSignature(): Buffer {
    return this.buffer.subarray(LMS_IDENTIFIER_LENGTH);
  }

  /** The LMS leaf index that made this signature. */
  get leafIndex(): number {
    return this.lmsSignature.readUInt32BE(0);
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
      .regex(new RegExp(`^0x[0-9a-fA-F]{${TeeL1Signature.SIZE * 2}}$`), 'Not a TEE L1 signature')
      .transform(s => TeeL1Signature.fromString(s));
  }
}
