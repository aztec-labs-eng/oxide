import { Buffer32 } from '@aztec/foundation/buffer';
import { keccak256 } from '@aztec/foundation/crypto/keccak';

import { parseCoseSign1, parseNitroPayload } from './nitro_attestation/parsers.js';

/** One staging call to make against the portal before invoking `registerTee`. */
export interface CertStagingEntry {
  /** DER-encoded certificate. */
  cert: Buffer;
  /** Parent cert in the chain, which must already be in the cert manager — pre-pinned or staged by an earlier call. */
  parentCertHash: Buffer32;
}

export interface CertStagingEntries {
  /** Cabundle intermediates in chain order, root excluded because it is pre-pinned. Stage with `verifyTeeCACert`. */
  ca: CertStagingEntry[];
  /** Per-attestation enclave leaf cert. Stage with `verifyTeeClientCert` after every `ca` entry. */
  client: CertStagingEntry;
  /** Binds the staged COSE signature to this specific leaf. */
  leafCertHash: Buffer32;
}

/**
 * Split an attestation's cert chain into the entries that must be staged in the cert manager before `registerTee`.
 * Staging moves each P-384 verify into its own transaction; done inline, `registerTee` exceeds the per-tx gas limit.
 */
export function getCertStagingEntries(attestation: Buffer): CertStagingEntries {
  const { payloadBytes } = parseCoseSign1(attestation);
  const { caBundle, certificate: leafCert } = parseNitroPayload(payloadBytes);
  if (caBundle.length === 0) {
    throw new Error('Nitro cabundle is empty — expected at least the trusted root cert');
  }
  const ca: CertStagingEntry[] = [];
  for (let i = 1; i < caBundle.length; i++) {
    ca.push({
      cert: caBundle[i],
      parentCertHash: Buffer32.fromBuffer(keccak256(caBundle[i - 1])),
    });
  }
  const leafCertHash = Buffer32.fromBuffer(keccak256(leafCert));
  const client: CertStagingEntry = {
    cert: leafCert,
    parentCertHash: Buffer32.fromBuffer(keccak256(caBundle[caBundle.length - 1])),
  };
  return { ca, client, leafCertHash };
}
