// TS mirror of `TEERegistrationLib._userDataDigest` in
// `l1-contracts/src/oxide/lib/TEERegistrationLib.sol`. Both sides hash the same 128-byte
// preimage so an enclave's COSE `user_data` field commits to the exact `(signing key, eth
// address, encryption key)` tuple the L1 contract recomputes when validating a `registerTee`
// call.
//
// Layout (128 bytes total, no separators):
//
//   domain prefix (12)  || pubKeyX (32) || pubKeyY (32) || ethAddress (20) || x25519PubKey (32)
//
// Bridge-context fields (portal, chainId, l2Bridge, rollupVersion) are intentionally absent —
// they're compiled into the enclave image, so PCR0 already commits to them.
import { Buffer32 } from '@aztec/foundation/buffer';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { schemas, zodFor } from '@aztec/foundation/schemas';
import { isHex } from '@aztec/foundation/string';

import { z } from 'zod';

/// 12 bytes ASCII. Must match `TEERegistrationLib.ATTESTATION_USER_DATA_DOMAIN`.
export const ATTESTATION_USER_DATA_DOMAIN = Buffer.from('oxide-tee/v1', 'ascii');

export interface UserData {
  /** Grumpkin X coordinate. Mirrored to L2 by `registerTee`. */
  publicKeyX: Fr;
  /** Grumpkin Y coordinate. Mirrored to L2 by `registerTee`. */
  publicKeyY: Fr;
  /**
   * L1 eth address used for ECDSA recovery of TEE-attested withdraw signatures. Derived from a
   * *separate* secp256k1 keypair the enclave holds — independent of `publicKeyX/Y`, which is
   * the Grumpkin pubkey on a different curve.
   */
  ethAddress: EthAddress;
  /** Raw X25519 (Curve25519) public key (RFC 7748). */
  encryptionPublicKey: Buffer32;
}

export function serializeUserData(userData: UserData): Buffer {
  return Buffer.concat([
    ATTESTATION_USER_DATA_DOMAIN,
    userData.publicKeyX.toBuffer(),
    userData.publicKeyY.toBuffer(),
    userData.ethAddress.toBuffer(),
    userData.encryptionPublicKey.toBuffer(),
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

// TODO(alvaro): `schemas.Buffer32` upstream is `z.string().transform(Buffer32.fromString)`. `Buffer32.fromString`
// reads `this.SIZE`, so zod calling it unbound as `effect.transform(...)` makes `this` the effect
// descriptor and the length check always blows up with "Expected NaN characters long". Wrap the
// static call in an arrow so the class context is preserved. Drop this and use `schemas.Buffer32`
// once upstream switches to `Buffer32.SIZE` (or a bound reference).
const buffer32Schema = z
  .string()
  .refine(isHex, 'Not a valid hex string')
  .transform(s => Buffer32.fromString(s));

export const userDataSchema = zodFor<UserData>()(
  z.object({
    publicKeyX: schemas.Fr,
    publicKeyY: schemas.Fr,
    ethAddress: EthAddress.schema,
    encryptionPublicKey: buffer32Schema,
  }),
);
