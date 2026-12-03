import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib-tee/attestation/attestation_data.js';
import { computeAttestationUserData } from '@oxide/oxide-lib-tee/attestation/user_data.js';
import type { AttestationProvider } from '@oxide/oxide-lib-tee/attestation_provider.js';
import { decodeEnclaveKeys, encodeEnclaveKeys } from '@oxide/oxide-lib-tee/enclave_keys.js';
import { type EnclaveEncryptionKeypair, generateEncryptionKeypair } from '@oxide/oxide-lib-tee/encryption.js';

import { secpPublicKeyFromPrivateKey } from './libsecp256k1_signer.js';
import { SignatureBudget, type SignatureBudgetWorkerData } from './signature_budget.js';

/**
 * The enclave's long-lived secrets plus the boot attestation binding them. Generated once at boot
 * on the main thread and shared with every request worker, so all workers sign as the same
 * enclave identity.
 */
export interface EnclaveKeyMaterial {
  signingKey: Buffer32;
  encryptionKeypair: EnclaveEncryptionKeypair;
  attestation: AttestationData;
}

/** Generate fresh enclave keys and fetch the attestation committing to them. */
export async function createEnclaveKeyMaterial(attestationProvider: AttestationProvider): Promise<EnclaveKeyMaterial> {
  const signingKey = Buffer32.random();
  const publicKey = secpPublicKeyFromPrivateKey(signingKey);
  const encryptionKeypair = await generateEncryptionKeypair();
  // One secp256k1 key signs for both L1 and L2. Each role is typed, so a later change can give a role its own key.
  const userData = {
    keys: encodeEnclaveKeys({ l1Signing: publicKey, noteSigning: publicKey, encryption: encryptionKeypair.publicKey }),
  };
  const attestation = await attestationProvider.attest(computeAttestationUserData(userData));
  return { signingKey, encryptionKeypair, attestation: { attestation, userData } };
}

/**
 * Structured-clone-safe form of the enclave key material passed to each worker via `workerData`: raw bytes/strings,
 * plus the P-256 private key's `CryptoKey` handle, which clones as-is.
 */
export interface EnclaveWorkerData {
  signingKey: Uint8Array;
  encPrivateKey: CryptoKey;
  /** The attested keys, as `{ role, algorithm, key }` with the key as raw bytes. */
  keys: { role: number; algorithm: number; key: Uint8Array }[];
  attestationDoc: Uint8Array;
  signatureBudget: SignatureBudgetWorkerData;
}

export function toWorkerData(material: EnclaveKeyMaterial, budget: SignatureBudget): EnclaveWorkerData {
  const { userData } = material.attestation;
  return {
    signatureBudget: budget.toWorkerData(),
    signingKey: material.signingKey.toBuffer(),
    encPrivateKey: material.encryptionKeypair.privateKey,
    keys: userData.keys.map(({ role, algorithm, key }) => ({ role, algorithm, key: Uint8Array.from(key) })),
    attestationDoc: material.attestation.attestation,
  };
}

export function fromWorkerData(
  data: EnclaveWorkerData,
  onSignatureBudgetExhausted?: () => void,
): {
  material: EnclaveKeyMaterial;
  budget: SignatureBudget;
} {
  const userData = { keys: data.keys.map(({ role, algorithm, key }) => ({ role, algorithm, key: Buffer.from(key) })) };
  return {
    material: {
      signingKey: Buffer32.fromBuffer(Buffer.from(data.signingKey)),
      encryptionKeypair: {
        publicKey: decodeEnclaveKeys(userData.keys).encryption,
        privateKey: data.encPrivateKey,
      },
      attestation: { attestation: Buffer.from(data.attestationDoc), userData },
    },
    budget: SignatureBudget.fromWorkerData(data.signatureBudget, onSignatureBudgetExhausted),
  };
}
