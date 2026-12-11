import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib-tee/attestation/attestation_data.js';
import { computeAttestationUserData } from '@oxide/oxide-lib-tee/attestation/user_data.js';
import type { AttestationProvider } from '@oxide/oxide-lib-tee/attestation_provider.js';
import { decodeEnclaveKeys, encodeEnclaveKeys } from '@oxide/oxide-lib-tee/enclave_keys.js';
import type { EncryptionPublicKey } from '@oxide/oxide-lib-tee/encryption.js';
import {
  type NativeEncryptionPrivateKey,
  encryptionKeypairFromKeys,
  generateEncryptionKeypair,
} from '@oxide/oxide-lib-tee/encryption_native.js';

import type { KeyObject } from 'node:crypto';

import { secpPublicKeyFromPrivateKey } from './libsecp256k1_signer.js';
import { generateNoteSigningKey, noteSigningPublicKey } from './p384_signer.js';
import { SignatureBudget, type SignatureBudgetWorkerData } from './signature_budget.js';

/**
 * The enclave's long-lived secrets plus the boot attestation binding them. Generated once at boot
 * on the main thread and shared with every request worker, so all workers sign as the same
 * enclave identity.
 */
export interface EnclaveKeyMaterial {
  /** secp256k1 key for the L1 finalisation signatures. */
  signingKey: Buffer32;
  /** P-384 key for the note and withdrawal signatures on L2. */
  noteSigningKey: KeyObject;
  encryptionKeypair: { publicKey: EncryptionPublicKey; privateKey: NativeEncryptionPrivateKey };
  attestation: AttestationData;
}

/** Generate fresh enclave keys and fetch the attestation committing to them. */
export async function createEnclaveKeyMaterial(attestationProvider: AttestationProvider): Promise<EnclaveKeyMaterial> {
  const signingKey = Buffer32.random();
  const publicKey = secpPublicKeyFromPrivateKey(signingKey);
  const noteSigningKey = generateNoteSigningKey();
  const encryptionKeypair = (await generateEncryptionKeypair()) as EnclaveKeyMaterial['encryptionKeypair'];
  const userData = {
    keys: encodeEnclaveKeys({
      l1Signing: publicKey,
      noteSigning: noteSigningPublicKey(noteSigningKey),
      encryption: encryptionKeypair.publicKey,
    }),
  };
  const attestation = await attestationProvider.attest(computeAttestationUserData(userData));
  return { signingKey, noteSigningKey, encryptionKeypair, attestation: { attestation, userData } };
}

/**
 * Structured-clone-safe form of the enclave key material passed to each worker via `workerData`: raw bytes/strings,
 * plus the `KeyObject`s of the note signing key and of the HPKE decapsulation key, which clone as-is.
 */
export interface EnclaveWorkerData {
  signingKey: Uint8Array;
  noteSigningKey: KeyObject;
  /** The ML-KEM-1024 and P-384 parts of the HPKE decapsulation key. */
  encMlkemKey: KeyObject;
  encEcdhKey: KeyObject;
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
    noteSigningKey: material.noteSigningKey,
    encMlkemKey: material.encryptionKeypair.privateKey.mlkem,
    encEcdhKey: material.encryptionKeypair.privateKey.ecdh,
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
  const encryptionKeypair = encryptionKeypairFromKeys(data.encMlkemKey, data.encEcdhKey);
  if (!encryptionKeypair.publicKey.equals(decodeEnclaveKeys(userData.keys).encryption)) {
    throw new Error('worker HPKE key does not match the attested encryption key');
  }
  return {
    material: {
      signingKey: Buffer32.fromBuffer(Buffer.from(data.signingKey)),
      noteSigningKey: data.noteSigningKey,
      encryptionKeypair: encryptionKeypair as EnclaveKeyMaterial['encryptionKeypair'],
      attestation: { attestation: Buffer.from(data.attestationDoc), userData },
    },
    budget: SignatureBudget.fromWorkerData(data.signatureBudget, onSignatureBudgetExhausted),
  };
}
