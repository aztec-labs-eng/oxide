import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib-tee/attestation/attestation_data.js';
import { computeAttestationUserData } from '@oxide/oxide-lib-tee/attestation/user_data.js';
import type { AttestationProvider } from '@oxide/oxide-lib-tee/attestation_provider.js';
import {
  type EnclaveEncryptionKeypair,
  EncryptionPublicKey,
  generateEncryptionKeypair,
} from '@oxide/oxide-lib-tee/encryption.js';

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
  const userData = {
    publicKeyX: publicKey.x,
    publicKeyY: publicKey.y,
    encryptionPublicKey: encryptionKeypair.publicKey,
  };
  const attestation = await attestationProvider.attest(computeAttestationUserData(userData));
  return { signingKey, encryptionKeypair, attestation: { attestation, userData } };
}

/**
 * Structured-clone-safe form of the enclave key material passed to each worker via `workerData`: raw bytes/strings,
 * plus the encryption private key's `CryptoKey` handle, which clones as-is.
 */
export interface EnclaveWorkerData {
  signingKey: Uint8Array;
  encPrivateKey: CryptoKey;
  encPublicKey: Uint8Array;
  signerPubKeyX: Uint8Array;
  signerPubKeyY: Uint8Array;
  attestationDoc: Uint8Array;
  signatureBudget: SignatureBudgetWorkerData;
}

export function toWorkerData(material: EnclaveKeyMaterial, budget: SignatureBudget): EnclaveWorkerData {
  const { userData } = material.attestation;
  return {
    signatureBudget: budget.toWorkerData(),
    signingKey: material.signingKey.toBuffer(),
    encPrivateKey: material.encryptionKeypair.privateKey,
    encPublicKey: userData.encryptionPublicKey.toBuffer(),
    signerPubKeyX: userData.publicKeyX.toBuffer(),
    signerPubKeyY: userData.publicKeyY.toBuffer(),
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
  const userData = {
    publicKeyX: Buffer32.fromBuffer(Buffer.from(data.signerPubKeyX)),
    publicKeyY: Buffer32.fromBuffer(Buffer.from(data.signerPubKeyY)),
    encryptionPublicKey: EncryptionPublicKey.fromBuffer(data.encPublicKey),
  };
  return {
    material: {
      signingKey: Buffer32.fromBuffer(Buffer.from(data.signingKey)),
      encryptionKeypair: {
        publicKey: userData.encryptionPublicKey,
        privateKey: data.encPrivateKey,
      },
      attestation: { attestation: Buffer.from(data.attestationDoc), userData },
    },
    budget: SignatureBudget.fromWorkerData(data.signatureBudget, onSignatureBudgetExhausted),
  };
}
