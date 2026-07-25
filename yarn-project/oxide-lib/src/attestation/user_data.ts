// TS mirror of `TEERegistrationLib._userDataDigest` in
// `l1-contracts/src/core/lib/TEERegistrationLib.sol`.
import { Buffer32 } from '@aztec/foundation/buffer';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import { zodFor } from '@aztec/foundation/schemas';
import { isHex } from '@aztec/foundation/string';

import { z } from 'zod';

// Must match `TEERegistrationLib.ATTESTATION_USER_DATA_DOMAIN`.
export const ATTESTATION_USER_DATA_DOMAIN = Buffer.from('oxide-tee/v1', 'ascii');

export interface UserData {
  /** Secp256k1 pubkey X coordinate (32 bytes BE). */
  publicKeyX: Buffer32;
  /** Secp256k1 pubkey Y coordinate (32 bytes BE). */
  publicKeyY: Buffer32;
  /** P-256 encryption pubkey X coordinate (32 bytes BE). */
  encPubKeyX: Buffer32;
  /** P-256 encryption pubkey Y coordinate (32 bytes BE). */
  encPubKeyY: Buffer32;
}

function serializeUserData(userData: UserData): Buffer {
  return Buffer.concat([
    ATTESTATION_USER_DATA_DOMAIN,
    userData.publicKeyX.toBuffer(),
    userData.publicKeyY.toBuffer(),
    userData.encPubKeyX.toBuffer(),
    userData.encPubKeyY.toBuffer(),
  ]);
}

/** The commitment the enclave is expected to publish in the attestation's `user_data`. */
export function computeAttestationUserData(userData: UserData): Buffer {
  return sha256(serializeUserData(userData));
}

// TODO(alvaro): drop the arrow and use `schemas.Buffer32` once upstream stops calling `Buffer32.fromString` unbound —
// zod's unbound call leaves `this.SIZE` undefined and every parse fails with "Expected NaN characters long".
const buffer32Schema = z
  .string()
  .refine(isHex, 'Not a valid hex string')
  .transform(s => Buffer32.fromString(s));

export const userDataSchema = zodFor<UserData>()(
  z.object({
    publicKeyX: buffer32Schema,
    publicKeyY: buffer32Schema,
    encPubKeyX: buffer32Schema,
    encPubKeyY: buffer32Schema,
  }),
);
