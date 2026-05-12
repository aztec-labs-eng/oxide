// Verify that an attestation document binds the public keys (signing + encryption) to the
// expected bridge context. *This* is the security-critical step: without it, a malicious
// operator could swap the X25519 encryption pubkey out from under the client and read
// "encrypted" traffic. The recompute-and-compare check rejects that.
//
// The attestation is always a real COSE_Sign1 Nitro doc (real AWS Nitro NSM in production,
// synthetic CA-signed doc in local-dev). Parsing, COSE signature verification, and the embedded
// user_data binding check all happen in-process via `verifyNitroAttestation`.
import { Point } from '@aztec/aztec.js/fields';

import { verifyNitroAttestation } from '@oxide/tee-attestation/nitro_attestation/verify_nitro_attestation.js';
import { buildAttestationUserData } from '@oxide/tee/attestation.js';
import type { AttestationData } from '@oxide/tee/codec.js';
import type { BridgeContext } from '@oxide/tee/types.js';

export interface VerifiedAttestation {
  publicKey: Point;
  ethAddress: AttestationData['ethAddress'];
  encryptionPublicKey: Buffer;
}

export interface VerifyAttestationOptions {
  /**
   * Pin the COSE certificate chain to a known root. Omit when the caller cannot supply one
   * out-of-band (the chain walk + signature check still happen — only the trust-anchor
   * pinning is skipped). Pass the real AWS Nitro root cert here once it's wired into the
   * operator scripts to pin against a known anchor.
   */
  trustedRootCertificates?: Buffer[];
}

/**
 * Validate that `attestation.attestation` carries a user_data hash equal to
 * sha256(domain ‖ signing pk ‖ ethAddr ‖ X25519 pk ‖ bridge context). On match, return the
 * three pubkeys. On mismatch — or COSE parse / signature / cert-chain failure — throw.
 */
export function verifyAttestation(
  attestation: AttestationData,
  bridgeContext: BridgeContext,
  options: VerifyAttestationOptions = {},
): VerifiedAttestation {
  if (attestation.encryptionPublicKey.length !== 32) {
    throw new Error(`attestation: encryptionPublicKey must be 32 bytes, got ${attestation.encryptionPublicKey.length}`);
  }
  const publicKey = new Point(attestation.publicKeyX, attestation.publicKeyY, false);
  const expectedUserData = buildAttestationUserData(
    publicKey,
    attestation.ethAddress,
    attestation.encryptionPublicKey,
    bridgeContext,
  );

  verifyNitroAttestation({
    attestationDocument: attestation.attestation,
    trustedRootCertificates: options.trustedRootCertificates,
    expectedUserData,
  });

  return {
    publicKey,
    ethAddress: attestation.ethAddress,
    encryptionPublicKey: attestation.encryptionPublicKey,
  };
}
