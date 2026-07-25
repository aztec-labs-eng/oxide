import type { ParsedNitroAttestation } from './nitro_attestation/parsers.js';
import { verifyNitroAttestation } from './nitro_attestation/verify_nitro_attestation.js';
import { type UserData, computeAttestationUserData } from './user_data.js';

export interface TeeAttestationVerificationInput {
  /** Raw AWS Nitro attestation document: COSE_Sign1 CBOR bytes. */
  attestationDocument: Buffer;
  /** Trusted AWS Nitro root certificates in DER or PEM form. */
  trustedRootCertificates: Buffer[];
  /** Keys the caller expects the enclave to have committed to. */
  userData: UserData;
  /** Optional expected Nitro `nonce` binding. */
  expectedNonce?: Buffer;
  /** Certificate validation time. Defaults to the attestation timestamp when present. */
  now?: Date;
}

/**
 * Verifies an attestation and additionally asserts it commits to `input.userData`. Use when the caller already knows
 * which keys the enclave should be running with.
 */
export function verifyTeeAttestation(input: TeeAttestationVerificationInput): ParsedNitroAttestation {
  const expectedUserData = computeAttestationUserData(input.userData);
  return verifyNitroAttestation({
    attestationDocument: input.attestationDocument,
    trustedRootCertificates: input.trustedRootCertificates,
    expectedUserData,
    expectedNonce: input.expectedNonce,
    now: input.now,
  });
}
