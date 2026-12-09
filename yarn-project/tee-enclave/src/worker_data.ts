import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib-tee/attestation/attestation_data.js';
import { computeAttestationUserData } from '@oxide/oxide-lib-tee/attestation/user_data.js';
import type { AttestationProvider } from '@oxide/oxide-lib-tee/attestation_provider.js';
import {
  type EnclaveEncryptionKeypair,
  P256PublicKey,
  generateEncryptionKeypair,
} from '@oxide/oxide-lib-tee/encryption.js';
import { TeePublicKey } from '@oxide/oxide-lib-tee/tee_lms.js';

import { type LmsKeyWorkerData, LmsPrivateKey } from './lms_signer.js';
import type { SignatureBudget } from './signature_budget.js';

/**
 * The enclave's long-lived secrets plus the boot attestation binding them. Generated once at boot
 * on the main thread and shared with every request worker, so all workers sign as the same
 * enclave identity.
 */
export interface EnclaveKeyMaterial {
  /** The LMS key that signs all the enclave's operations. It owns the signature budget counter. */
  lmsKey: LmsPrivateKey;
  encryptionKeypair: EnclaveEncryptionKeypair;
  attestation: AttestationData;
}

/**
 * Generate fresh enclave keys and fetch the attestation committing to them. The LMS key comes first, because the
 * attestation commits to its root. Its keygen runs before the attestation, so it does not use up the registration
 * window. `lmsKey` lets tests pass a small key.
 */
export async function createEnclaveKeyMaterial(
  attestationProvider: AttestationProvider,
  lmsKey?: LmsPrivateKey,
): Promise<EnclaveKeyMaterial> {
  const lms = lmsKey ?? (await LmsPrivateKey.generate());
  const encryptionKeypair = await generateEncryptionKeypair();
  const userData = {
    publicKey: TeePublicKey.fromBuffer(lms.encodedPublicKey),
    encPubKeyX: encryptionKeypair.publicKey.x,
    encPubKeyY: encryptionKeypair.publicKey.y,
  };
  const attestation = await attestationProvider.attest(computeAttestationUserData(userData));
  return { lmsKey: lms, encryptionKeypair, attestation: { attestation, userData } };
}

/**
 * Structured-clone-safe form of the enclave key material passed to each worker via `workerData`: raw bytes/strings,
 * plus the P-256 private key's `CryptoKey` handle, which clones as-is.
 */
export interface EnclaveWorkerData {
  encPrivateKey: CryptoKey;
  encPubKeyX: Uint8Array;
  encPubKeyY: Uint8Array;
  attestationDoc: Uint8Array;
  /** The LMS key. Its shared buffers carry the leaf counter, so every worker counts on the same one. */
  lmsKey: LmsKeyWorkerData;
  /** Each worker rebuilds the budget from `lmsKey`, so the budget always counts on that key's counter. */
  signatureBudgetLimit: number;
}

export function toWorkerData(material: EnclaveKeyMaterial, budget: SignatureBudget): EnclaveWorkerData {
  if (!material.lmsKey.ownsBudget(budget)) {
    throw new Error('the signature budget must count on the LMS key counter');
  }
  const { userData } = material.attestation;
  return {
    lmsKey: material.lmsKey.toWorkerData(),
    signatureBudgetLimit: budget.effectiveLimit,
    encPrivateKey: material.encryptionKeypair.privateKey,
    encPubKeyX: userData.encPubKeyX.toBuffer(),
    encPubKeyY: userData.encPubKeyY.toBuffer(),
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
  const lmsKey = LmsPrivateKey.fromWorkerData(data.lmsKey);
  const userData = {
    publicKey: TeePublicKey.fromBuffer(lmsKey.encodedPublicKey),
    encPubKeyX: Buffer32.fromBuffer(Buffer.from(data.encPubKeyX)),
    encPubKeyY: Buffer32.fromBuffer(Buffer.from(data.encPubKeyY)),
  };
  return {
    material: {
      lmsKey,
      encryptionKeypair: {
        publicKey: P256PublicKey.fromCoordinates({ x: userData.encPubKeyX, y: userData.encPubKeyY }),
        privateKey: data.encPrivateKey,
      },
      attestation: { attestation: Buffer.from(data.attestationDoc), userData },
    },
    budget: lmsKey.createBudget(data.signatureBudgetLimit, onSignatureBudgetExhausted),
  };
}
