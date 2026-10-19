// The passkey account helpers that clients use. The other account address helpers are in
// `@oxide/oxide-lib-tee/account_address.js`, which this module re-exports. The enclave does not use this code, so a change
// here does not change the enclave PCR0.
import type { Fr } from '@aztec-labs/aztec.js/fields';
import { schemas, zodFor } from '@aztec-labs/foundation/schemas';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computePartialAddress } from '@aztec-labs/stdlib/contract';
import type { PublicKeys } from '@aztec-labs/stdlib/keys';

import {
  type AccountInstancePreimage,
  type PasskeyPublicKey,
  WEBAUTHN_AUTHENTICATOR_DATA_LEN,
  WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN,
  type WebAuthnAuth,
  computeAccountAddress,
  computePasskeyImmutablesHash,
} from '@oxide/oxide-lib-tee/account_address.js';

import { z } from 'zod';

export * from '@oxide/oxide-lib-tee/account_address.js';

function fixedBufferHexSchema(length: number, name: string) {
  return schemas.BufferHex.refine(b => b.length === length, `${name} must be ${length} bytes`);
}

export const PasskeyPublicKeySchema = zodFor<PasskeyPublicKey>()(
  z.object({
    x: fixedBufferHexSchema(32, 'x'),
    y: fixedBufferHexSchema(32, 'y'),
  }),
);

export const WebAuthnAuthSchema = zodFor<WebAuthnAuth>()(
  z.object({
    authenticatorData: fixedBufferHexSchema(WEBAUTHN_AUTHENTICATOR_DATA_LEN, 'authenticatorData'),
    clientDataJSON: schemas.BufferHex.refine(
      b => b.length <= WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN,
      `clientDataJSON must be at most ${WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN} bytes`,
    ),
    signature: fixedBufferHexSchema(64, 'signature'),
  }),
);

/**
 * Signs authorization messages with an account's passkey.
 */
export interface PasskeySigner {
  readonly publicKey: PasskeyPublicKey;
  /** Produce a WebAuthn assertion whose challenge is the 32-byte big-endian encoding of `message`. */
  sign(message: Fr): Promise<WebAuthnAuth>;
}

export async function computePasskeyPartialAddress(
  instance: AccountInstancePreimage,
  passkey: PasskeyPublicKey,
): Promise<Fr> {
  return computePartialAddress({
    originalContractClassId: instance.contractClassId,
    salt: instance.salt,
    initializationHash: instance.initializationHash,
    deployer: instance.deployer,
    immutablesHash: await computePasskeyImmutablesHash(passkey),
  });
}

export async function computePasskeyAccountAddress(
  publicKeys: PublicKeys,
  instance: AccountInstancePreimage,
  passkey: PasskeyPublicKey,
): Promise<AztecAddress> {
  return computeAccountAddress(publicKeys, instance, await computePasskeyImmutablesHash(passkey));
}
