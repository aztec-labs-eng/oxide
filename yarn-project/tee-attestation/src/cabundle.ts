import { Buffer32 } from '@aztec/foundation/buffer';
import { keccak256 } from '@aztec/foundation/crypto/keccak';

import { parseCoseSign1, parseNitroPayload } from './nitro_attestation/parsers.js';

/** One `verifyTeeCACert(cert, parentCertHash)` call to stage before `registerTee`. */
export interface CAStagingEntry {
  /** DER-encoded intermediate CA certificate. */
  cert: Buffer;
  /** `keccak256` of the parent cert in the chain. The parent must already be in the cert manager
   *  — either pre-pinned (the root) or staged by an earlier `verifyTeeCACert` call. */
  parentCertHash: Buffer32;
}

/**
 * Extract the intermediate CA certs from a Nitro COSE_Sign1 attestation that need to be staged
 * in the cert manager before `registerTee` will accept the attestation. The first entry in the
 * COSE cabundle is the trusted root (which the cert manager has pre-pinned at construction, so
 * we skip it); the leaf cert is verified by the validator at `registerTee` time (also skipped
 * here). What remains are the intermediates the validator will walk between root and leaf —
 * returned in chain order, each paired with the keccak256 of its parent.
 *
 * Stage them by iterating in order:
 *
 * ```ts
 * for (const { cert, parentCertHash } of getCAStagingEntries(attestation)) {
 *   await portal.verifyTeeCACert(cert, parentCertHash, { waitForReceipt: true });
 * }
 * ```
 *
 * Returns an empty array when the COSE cabundle has length 1 (leaf signed directly by root —
 * no intermediates to stage).
 */
export function getCAStagingEntries(attestation: Buffer): CAStagingEntry[] {
  const { payloadBytes } = parseCoseSign1(attestation);
  const caBundle = parseNitroPayload(payloadBytes).caBundle;
  if (caBundle.length === 0) {
    throw new Error('Nitro cabundle is empty — expected at least the trusted root cert');
  }
  const entries: CAStagingEntry[] = [];
  for (let i = 1; i < caBundle.length; i++) {
    entries.push({
      cert: caBundle[i],
      parentCertHash: Buffer32.fromBuffer(keccak256(caBundle[i - 1])),
    });
  }
  return entries;
}
