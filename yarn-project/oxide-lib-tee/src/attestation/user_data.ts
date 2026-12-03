// TS mirror of `TEERegistrationLib.userDataDigest` in
// `l1-contracts/src/core/lib/TEERegistrationLib.sol`.
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import { schemas, zodFor } from '@aztec-labs/foundation/schemas';

import { z } from 'zod';

import type { EnclaveKey } from '../enclave_keys.js';

/// 12 bytes ASCII. Must match `TEERegistrationLib.ATTESTATION_USER_DATA_DOMAIN`.
export const ATTESTATION_USER_DATA_DOMAIN = Buffer.from('oxide-tee/v2', 'ascii');

/** The keys an enclave commits to in its attestation `user_data`. */
export interface UserData {
  /** One key for each role, in role order. See `enclave_keys.ts`. */
  keys: EnclaveKey[];
}

/** `domain || for each key: role (1) || algorithm (1) || key length (2, big-endian) || key`. */
export function serializeUserData(userData: UserData): Buffer {
  return Buffer.concat([
    ATTESTATION_USER_DATA_DOMAIN,
    ...userData.keys.map(({ role, algorithm, key }) => {
      const header = Buffer.alloc(4);
      header.writeUInt8(role, 0);
      header.writeUInt8(algorithm, 1);
      header.writeUInt16BE(key.length, 2);
      return Buffer.concat([header, key]);
    }),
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

const uint8Schema = z.number().int().min(0).max(0xff);

const enclaveKeySchema = zodFor<EnclaveKey>()(
  z.object({
    role: uint8Schema,
    algorithm: uint8Schema,
    key: schemas.Buffer.refine(b => b.length <= 0xffff, 'Key too long'),
  }),
);

export const userDataSchema = zodFor<UserData>()(z.object({ keys: z.array(enclaveKeySchema) }));
