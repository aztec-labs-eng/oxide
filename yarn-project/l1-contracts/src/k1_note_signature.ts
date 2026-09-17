import { Buffer32 } from '@aztec/foundation/buffer';

import { type K1NoteSignature, k1NoteSignatureToRS, k1SignatureToK1NoteSignature } from '@oxide/oxide-lib/types.js';

import type { Hex } from 'viem';

/** Length of the `r || s` encoding: two 32-byte big-endian words. */
export const K1_NOTE_SIGNATURE_BYTES = 64;

/**
 * The `r || s` bytes of a TEE creation signature, the form every ABI consumer spells an ECDSA signature in.
 * The limb form the Noir contract verifies carries the same two numbers in 128-bit halves.
 */
export function encodeK1NoteSignature(signature: K1NoteSignature): Hex {
  const { r, s } = k1NoteSignatureToRS(signature);
  return `0x${r.toBuffer().toString('hex')}${s.toBuffer().toString('hex')}`;
}

/** Inverse of {@link encodeK1NoteSignature}. Throws unless `bytes` is exactly `r || s`. */
export function decodeK1NoteSignature(bytes: Hex): K1NoteSignature {
  const buffer = Buffer.from(bytes.replace(/^0x/, ''), 'hex');
  if (buffer.length !== K1_NOTE_SIGNATURE_BYTES) {
    throw new Error(`Expected a ${K1_NOTE_SIGNATURE_BYTES}-byte creation signature, got ${buffer.length} bytes`);
  }
  return k1SignatureToK1NoteSignature({
    r: Buffer32.fromBuffer(buffer.subarray(0, 32)),
    s: Buffer32.fromBuffer(buffer.subarray(32)),
  });
}
