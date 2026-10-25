// The refund signer and owner handles that clients use. The signature and its verification are in
// `@oxide/oxide-lib-tee/refund_destination_signature.js`, which this module re-exports.
import type { Fr, GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import type { PublicKeys } from '@aztec-labs/stdlib/keys';

import type { AccountInstancePreimage } from '@oxide/oxide-lib-tee/account_address.js';

import type { PasskeySigner } from './account_address.js';

export * from '@oxide/oxide-lib-tee/refund_destination_signature.js';

// ---------------------------------------------------------------------------
// Account handle.
// ---------------------------------------------------------------------------

/** Signs refund destinations with a passkey of the account. */
export interface PasskeyRefundDestinationSigner {
  kind: 'passkey';
  passkeySigner: PasskeySigner;
  /** The slots of the account's passkey set. */
  passkeySet: Fr[];
}

/**
 * Signs refund destinations with the account's master fallback secret key. The key store and the TEE never hold this
 * key, so it is the second factor of an account without a passkey.
 */
export interface FallbackKeyRefundDestinationSigner {
  kind: 'fallbackKey';
  fbskM: GrumpkinScalar;
}

export type RefundDestinationSigner = PasskeyRefundDestinationSigner | FallbackKeyRefundDestinationSigner;

/** An account whose funds a refund recovers: its address, and the public keys and instance that hash to it. */
export interface RefundOwner {
  address: AztecAddress;
  publicKeys: PublicKeys;
  instance: AccountInstancePreimage;
}
