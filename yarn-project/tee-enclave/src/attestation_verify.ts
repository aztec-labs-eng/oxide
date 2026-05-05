// Verify that an attestation document binds the public keys (signing + encryption) to the
// expected bridge context. *This* is the security-critical step: without it, a malicious
// operator could swap the X25519 encryption pubkey out from under the client and read
// "encrypted" traffic. The recompute-and-compare check rejects that.
//
// Stub mode (local-dev): the StubAttestationProvider wraps user_data verbatim with a fixed
// prefix, so we can parse it directly. Real Nitro mode is COSE_Sign1+CBOR — out of scope for
// this PR; signature/PCR verification was already done out-of-band by the operator before
// `addTee`. A follow-up will pull in a CBOR decoder and verify in-process.
import { Point } from '@aztec/aztec.js/fields';

import type { BridgeContext } from '@oxide/tee/types.js';

import { buildAttestationUserData } from './attestation.js';
import { type AttestationData } from './codec.js';

/** Magic prefix the dev stub puts in front of the raw user_data bytes. */
const STUB_PREFIX = Buffer.from('STUB-ATTEST');

export type AttestationKind = 'stub' | 'nitro';

export interface VerifiedAttestation {
  kind: AttestationKind;
  publicKey: Point;
  ethAddress: AttestationData['ethAddress'];
  encryptionPublicKey: Buffer;
}

/**
 * Validate that `attestation.attestation` carries a user_data hash equal to
 * sha256(domain ‖ signing pk ‖ ethAddr ‖ X25519 pk ‖ bridge context). On match, return the
 * three pubkeys. On mismatch, throw.
 *
 * For stub attestations: parses the embedded user_data and compares directly. For real Nitro
 * docs: sees the absence of the stub prefix and either (a) defers to the operator's external
 * verification (default: throws unless `allowUnverifiedNitro` is set) or (b) skips the check
 * after a follow-up adds CBOR/COSE parsing.
 */
export function verifyAttestation(
  attestation: AttestationData,
  bridgeContext: BridgeContext,
  options: { allowUnverifiedNitro?: boolean } = {},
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

  const doc = attestation.attestation;
  if (doc.length >= STUB_PREFIX.length && doc.subarray(0, STUB_PREFIX.length).equals(STUB_PREFIX)) {
    const embedded = doc.subarray(STUB_PREFIX.length);
    if (!embedded.equals(expectedUserData)) {
      throw new Error('attestation: stub user_data mismatch — encryption pubkey or bridge context tampered');
    }
    return {
      kind: 'stub',
      publicKey,
      ethAddress: attestation.ethAddress,
      encryptionPublicKey: attestation.encryptionPublicKey,
    };
  }

  // Real Nitro COSE_Sign1 doc. Full in-process verification (CBOR parse + cert chain + PCR
  // allowlist) is a follow-up — for now, callers must opt in explicitly via this flag, and
  // are expected to have run AWS-provided tooling against the archived attestation file.
  if (!options.allowUnverifiedNitro) {
    throw new Error(
      'attestation: real-Nitro attestation parsing is not implemented in-process yet. ' +
        'Pass { allowUnverifiedNitro: true } after externally verifying the COSE_Sign1 doc, ' +
        'or use the local stub provider in tests.',
    );
  }
  return {
    kind: 'nitro',
    publicKey,
    ethAddress: attestation.ethAddress,
    encryptionPublicKey: attestation.encryptionPublicKey,
  };
}
