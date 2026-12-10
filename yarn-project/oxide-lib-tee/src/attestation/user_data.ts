// TS mirror of `TEERegistrationLib._userDataDigest` in
// `l1-contracts/src/core/lib/TEERegistrationLib.sol`.
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import { zodFor } from '@aztec-labs/foundation/schemas';

import { z } from 'zod';

import { EncryptionPublicKey } from '../encryption.js';
import { TeePublicKey } from '../tee_lms.js';

/// 12 bytes ASCII. Must match `TEERegistrationLib.ATTESTATION_USER_DATA_DOMAIN`.
export const ATTESTATION_USER_DATA_DOMAIN = Buffer.from('oxide-tee/v2', 'ascii');

export interface UserData {
  /** The LMS public key that signs all the enclave's operations (48 bytes). */
  publicKey: TeePublicKey;
  /** The MLKEM1024-P384 public key that clients seal requests to (1665 bytes). */
  encryptionPublicKey: EncryptionPublicKey;
}

/** The `user_data` preimage. It commits to the encryption key by its SHA-256 hash, as `TeeRegistry` stores it. */
export function serializeUserData(userData: UserData): Buffer {
  return Buffer.concat([
    ATTESTATION_USER_DATA_DOMAIN,
    userData.publicKey.toBuffer(),
    userData.encryptionPublicKey.hash().toBuffer(),
  ]);
}

/**
 * Compute the SHA-256 commitment the enclave is expected to publish in `user_data`. Pass the
 * result as `expectedUserData` to `verifyNitroAttestation`, or compare it directly to a parsed
 * Nitro attestation's `user_data` field. `verifyTeeAttestation` calls this internally.
 */
export function computeAttestationUserData(userData: UserData): Buffer {
  return sha256(serializeUserData(userData));
}

export const userDataSchema = zodFor<UserData>()(
  z.object({
    publicKey: TeePublicKey.schema,
    encryptionPublicKey: EncryptionPublicKey.schema,
  }),
);
