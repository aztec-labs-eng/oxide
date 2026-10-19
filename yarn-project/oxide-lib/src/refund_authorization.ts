// The refund authorization schema and the account handle that clients use. The verification is in
// `@oxide/oxide-lib-tee/refund_authorization.js`, which this module re-exports. The enclave does not use this code, so a
// change here does not change the enclave PCR0.
import { Fr, type GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import { Point as GrumpkinPoint } from '@aztec-labs/foundation/curves/grumpkin';
import { schemas, zodFor } from '@aztec-labs/foundation/schemas';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { PublicKeys } from '@aztec-labs/stdlib/keys';

import { computeAccountAddress, computePasskeySetImmutablesHash } from '@oxide/oxide-lib-tee/account_address.js';
import type { AccountInstancePreimage } from '@oxide/oxide-lib-tee/account_address.js';
import { MAX_ACCOUNT_PASSKEYS } from '@oxide/oxide-lib-tee/oxide_constants.gen.js';
import type { RefundAuthorization } from '@oxide/oxide-lib-tee/refund_authorization.js';
import { boundedArray } from '@oxide/oxide-lib-tee/types.js';

import { z } from 'zod';

import { PasskeyPublicKeySchema, type PasskeySigner, WebAuthnAuthSchema } from './account_address.js';

export * from '@oxide/oxide-lib-tee/refund_authorization.js';

/** Hex-buffer schema of a {@link RefundAuthorization}. `types.ts` carries the base64 transport variant. */
export const RefundAuthorizationSchema = zodFor<RefundAuthorization>()(
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('passkey'),
      passkey: PasskeyPublicKeySchema,
      webauthn: WebAuthnAuthSchema,
      passkeySet: boundedArray(schemas.Fr, MAX_ACCOUNT_PASSKEYS, 'passkeySet', { exact: true }),
    }),
    z.object({
      kind: z.literal('fallbackKey'),
      fbpkM: GrumpkinPoint.schema,
      signature: z.object({
        sLo: schemas.Fr,
        sHi: schemas.Fr,
        eLo: schemas.Fr,
        eHi: schemas.Fr,
      }),
    }),
  ]),
);

// ---------------------------------------------------------------------------
// Account handle.
// ---------------------------------------------------------------------------

/** Authorizes refunds with the account's passkey. */
export interface PasskeyRefundAuthorizer {
  kind: 'passkey';
  signer: PasskeySigner;
  /** The slots of the account's passkey set. */
  passkeySet: Fr[];
}

/**
 * Authorizes refunds with the account's master fallback secret key. The one address-preimage key the key store and
 * the TEE never hold, so it is the second factor an account without a passkey still has.
 */
export interface FallbackKeyRefundAuthorizer {
  kind: 'fallbackKey';
  masterFallbackSecretKey: GrumpkinScalar;
}

export type RefundAuthorizer = PasskeyRefundAuthorizer | FallbackKeyRefundAuthorizer;

/**
 * Everything a caller needs to prove that it owns an account whose funds a refund recovers: the address, the public
 * keys and instance preimage that hash to it, and the authorizer of the mode that address selects.
 */
export interface RefundOwner {
  address: AztecAddress;
  publicKeys: PublicKeys;
  instance: AccountInstancePreimage;
  authorizer: RefundAuthorizer;
}

/**
 * The address `owner`'s preimage hashes to, with the immutables hash of the mode its authorizer uses. Equal to
 * `owner.address` for a well-formed handle, and to something else when the caller paired the preimage with the wrong
 * mode or the wrong keys. Needs no signature, unlike {@link computeRefundOwnerAddress}.
 */
export async function deriveRefundOwnerAddress(owner: RefundOwner): Promise<AztecAddress> {
  const immutablesHash =
    owner.authorizer.kind === 'passkey' ? await computePasskeySetImmutablesHash(owner.authorizer.passkeySet) : Fr.ZERO;
  return computeAccountAddress(owner.publicKeys, owner.instance, immutablesHash);
}
