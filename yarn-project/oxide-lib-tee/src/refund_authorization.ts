/**
 * The owner's authorization of a refund, in either of the two modes the refund circuits accept.
 *
 * This module mirrors `noir-projects/refund_lib/src/authorization.nr` exactly.
 */
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { Point } from '@aztec-labs/foundation/curves/grumpkin';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { type PublicKeys, hashPublicKey } from '@aztec-labs/stdlib/keys';

import {
  type AccountInstancePreimage,
  type PasskeyPublicKey,
  type WebAuthnAuth,
  computeAccountAddress,
  computePasskeyHash,
  computePasskeySetImmutablesHash,
  verifyWebAuthnAuth,
} from './account_address.js';
import { verifyGrumpkinPoseidonSignature } from './grumpkin_schnorr_signature.js';
import type { GrumpkinPoseidonSignature } from './types.js';

// ---------------------------------------------------------------------------
// The authorization itself.
// ---------------------------------------------------------------------------

/** Passkey mode: a WebAuthn assertion by `passkey`, a passkey of the owner's passkey set. */
export interface PasskeyRefundAuthorization {
  kind: 'passkey';
  passkey: PasskeyPublicKey;
  webauthn: WebAuthnAuth;
  /** The slots of the owner's passkey set (see `passkeySetSlots`). */
  passkeySet: Fr[];
}

/**
 * Fallback-key mode: the account address commits to no passkey (`immutables_hash` is zero), and the owner authorizes
 * the refund with a Grumpkin-Schnorr signature under the master fallback key the address commits to through its public
 * keys. A fallback-key owner, such as an escrow contract whose keys derive from a shared secret, uses this mode.
 */
export interface FallbackKeyRefundAuthorization {
  kind: 'fallbackKey';
  fbpkM: Point;
  signature: GrumpkinPoseidonSignature;
}

export type RefundAuthorization = PasskeyRefundAuthorization | FallbackKeyRefundAuthorization;

/** The `immutables_hash` the owner's address preimage carries in `auth`'s mode. */
export function computeRefundImmutablesHash(auth: RefundAuthorization): Promise<Fr> {
  return auth.kind === 'passkey' ? computePasskeySetImmutablesHash(auth.passkeySet) : Promise.resolve(Fr.ZERO);
}

/**
 * The address the refund circuits derive for an owner that authorizes with `auth`.
 *
 * Mirrors the address check of `refund_lib::assert_refund_authorized`.
 */
export async function computeRefundOwnerAddress(
  publicKeys: PublicKeys,
  instance: AccountInstancePreimage,
  auth: RefundAuthorization,
): Promise<AztecAddress> {
  return computeAccountAddress(publicKeys, instance, await computeRefundImmutablesHash(auth));
}

/**
 * Check that `auth` authorizes `authMessage` for `owner`, with the same rules as
 * `refund_lib::assert_refund_authorized`: `publicKeys` and `instance` must hash to `owner` under the mode's immutables
 * hash, and the mode's authorization must verify. Never throws on malformed input; returns false instead.
 */
export async function verifyRefundAuthorization(
  publicKeys: PublicKeys,
  instance: AccountInstancePreimage,
  owner: AztecAddress,
  authMessage: Fr,
  auth: RefundAuthorization,
): Promise<boolean> {
  let derived: AztecAddress;
  try {
    derived = await computeRefundOwnerAddress(publicKeys, instance, auth);
  } catch {
    return false;
  }
  if (!derived.equals(owner)) {
    return false;
  }

  if (auth.kind === 'passkey') {
    try {
      const passkeyHash = await computePasskeyHash(auth.passkey);
      if (!auth.passkeySet.some(slot => slot.equals(passkeyHash))) {
        return false;
      }
    } catch {
      return false;
    }
    return await verifyWebAuthnAuth(auth.passkey, authMessage, auth.webauthn);
  }

  try {
    const fbpkMHash = await hashPublicKey(auth.fbpkM);
    if (!fbpkMHash.equals(publicKeys.fbpkMHash)) {
      return false;
    }
    return await verifyGrumpkinPoseidonSignature(auth.fbpkM, auth.signature, authMessage);
  } catch {
    return false;
  }
}
