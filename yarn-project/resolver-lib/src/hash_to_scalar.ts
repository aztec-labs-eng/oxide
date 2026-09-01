// RFC 9380 hash_to_field over one prime modulus: expand_message_xmd with SHA-256, m = 1, k = 128, count = 1.
// The SIPA v2 derivations pin L = 48 (engineering-design-docs/sipa_v2.md, section 6.6), which noble derives
// for any 249- to 256-bit modulus. TS reference for l1-contracts/src/periphery/lib/rfc9380/HashToScalar.sol.
import { hash_to_field as nobleHashToField } from '@noble/curves/abstract/hash-to-curve.js';
import { sha256 } from '@noble/hashes/sha2.js';

/** Derives one integer in `[0, q - 1]` from `message` under `dst`. Zero is a valid output. */
export function hashToScalar(message: Uint8Array, q: bigint, dst: string): bigint {
  const u = nobleHashToField(message, 1, { p: q, m: 1, k: 128, expand: 'xmd', hash: sha256, DST: dst });
  return u[0][0];
}
