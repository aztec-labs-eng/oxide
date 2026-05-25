import type { AttestationProvider } from '@oxide/oxide-lib/attestation.js';
import {
  LOCAL_DEV_PCR0,
  type TestCertChain,
  loadCertChainFromDir,
  signCoseAttestation,
} from '@oxide/tee-attestation/fixtures/gen_test_attestation.js';

/**
 * Dev attestation provider used outside of a real Nitro enclave (no /dev/nsm). Produces a
 * real-shaped COSE_Sign1 Nitro attestation signed by a synthetic CA chain — same one the e2e
 * suite uses against `TestCertManager`. The chain is read from `$OXIDE_TEE_LOCAL_CERTS_DIR`
 * (a directory written by `writeCertChainToDir`); this provider loads it at construction and
 * signs a fresh COSE doc per `attest()` call so downstream
 * consumers (`getPcr0`, `verifyNitroAttestation`, the on-chain `INitroValidator`) all round-trip
 * the way they would against a real Nitro doc.
 *
 * This class — and its `@oxide/tee-attestation` dep — intentionally live in `@oxide/tee-local`
 * rather than `@oxide/tee-enclave`, so the production EIF (built only from tee-enclave) doesn't
 * carry any test-fixture / cert-minting code in its PCR0 measurement.
 */
export class LocalAttestationProvider implements AttestationProvider {
  private readonly chain: TestCertChain;

  constructor(certsDir: string = requireLocalCertsDir()) {
    this.chain = loadCertChainFromDir(certsDir);
  }

  attest(userData: Buffer): Promise<Buffer> {
    return Promise.resolve(
      signCoseAttestation(this.chain, {
        pcr0: LOCAL_DEV_PCR0,
        userData,
        timestampMillis: Date.now(),
      }),
    );
  }
}

function requireLocalCertsDir(): string {
  const dir = process.env.OXIDE_TEE_LOCAL_CERTS_DIR;
  if (!dir) {
    throw new Error(
      'OXIDE_TEE_LOCAL_CERTS_DIR is required for local-attestation mode. ' +
        'Point it at a cert-chain directory written by writeCertChainToDir (@oxide/tee-attestation); ' +
        'the end-to-end-oxide suite generates equivalent chains in-process.',
    );
  }
  return dir;
}
