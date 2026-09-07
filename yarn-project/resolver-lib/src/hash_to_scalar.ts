// RFC 9380 hash_to_field over one prime modulus: expand_message_xmd with SHA-256, m = 1, k = 128, count = 1.
import { hash_to_field as nobleHashToField } from '@noble/curves/abstract/hash-to-curve.js';
import { sha256 } from '@noble/hashes/sha2.js';

/** Derives one integer in `[0, q - 1]` from `message` under `dst`. Zero is a valid output. */
export function hashToScalar(message: Uint8Array, q: bigint, dst: string): bigint {
  const u = nobleHashToField(message, 1, { p: q, m: 1, k: 128, expand: 'xmd', hash: sha256, DST: dst });
  return u[0][0];
}
