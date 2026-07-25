/**
 * Source of raw COSE_Sign1 attestation documents. Implementations (NSM in production, a synthetic CA chain in local
 * dev) live in their respective entry-point packages so the production EIF does not ship the local-dev cert code.
 */
export interface AttestationProvider {
  attest(userData: Buffer): Promise<Buffer>;
}
