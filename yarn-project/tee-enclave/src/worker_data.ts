import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib-tee/attestation/attestation_data.js';
import { computeAttestationUserData } from '@oxide/oxide-lib-tee/attestation/user_data.js';
import type { AttestationProvider } from '@oxide/oxide-lib-tee/attestation_provider.js';
import { decodeEnclaveKeys, encodeEnclaveKeys } from '@oxide/oxide-lib-tee/enclave_keys.js';
import { type EnclaveEncryptionKeypair, generateEncryptionKeypair } from '@oxide/oxide-lib-tee/encryption.js';

import { secpPublicKeyFromPrivateKey } from './libsecp256k1_signer.js';
import { encodeLmsPublicKey } from './lms.js';
import { type LmsKeyWorkerData, LmsPrivateKey } from './lms_signer.js';
import type { SignatureBudget } from './signature_budget.js';

/**
 * The enclave's long-lived secrets plus the boot attestation binding them. Generated once at boot
 * on the main thread and shared with every request worker, so all workers sign as the same
 * enclave identity.
 */
export interface EnclaveKeyMaterial {
  /** The secp256k1 key that signs notes and withdrawals on L2. */
  signingKey: Buffer32;
  /** The LMS key that signs the L1 finalisations. It owns the signature budget counter. */
  lmsKey: LmsPrivateKey;
  encryptionKeypair: EnclaveEncryptionKeypair;
  attestation: AttestationData;
}

/**
 * Generate fresh enclave keys and fetch the attestation committing to them. The LMS key comes first, because the
 * attestation commits to its root. Its keygen takes about 40-50 s on a 14-vCPU enclave and runs before the
 * attestation, so it does not use up the registration window. `lmsKey` lets tests pass a small key.
 */
export async function createEnclaveKeyMaterial(
  attestationProvider: AttestationProvider,
  lmsKey?: LmsPrivateKey,
): Promise<EnclaveKeyMaterial> {
  const lms = lmsKey ?? (await LmsPrivateKey.generate());
  const signingKey = Buffer32.random();
  const publicKey = secpPublicKeyFromPrivateKey(signingKey);
  const encryptionKeypair = await generateEncryptionKeypair();
  const userData = {
    keys: encodeEnclaveKeys({
      l1Signing: encodeLmsPublicKey(lms.publicKey),
      noteSigning: publicKey,
      encryption: encryptionKeypair.publicKey,
    }),
  };
  const attestation = await attestationProvider.attest(computeAttestationUserData(userData));
  return { signingKey, lmsKey: lms, encryptionKeypair, attestation: { attestation, userData } };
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
  const lmsKey = LmsPrivateKey.fromWorkerData(data.lmsKey);
  return {
    material: {
      signingKey: Buffer32.fromBuffer(Buffer.from(data.signingKey)),
      lmsKey,
      encryptionKeypair: {
        publicKey: decodeEnclaveKeys(userData.keys).encryption,
        privateKey: data.encPrivateKey,
      },
      attestation: { attestation: Buffer.from(data.attestationDoc), userData },
    },
    budget: lmsKey.createBudget(data.signatureBudgetLimit, onSignatureBudgetExhausted),
  };
}
