import { Fr } from '@aztec/foundation/curves/bn254';

export const BALANCES_STORAGE_SLOT = 3;

export const APPROVED_SIGNERS_STORAGE_SLOT = new Fr(4);

/**
 * Portal-protocol-wide constant secret used by the L1 -> L2 deposit / signer-registration
 * messages. Single source of truth in TS; mirrored on L1 as `TEEPortal.CONSTANT_SECRET_HASH`
 * which holds `computeSecretHash(PORTAL_CONSTANT_SECRET)`. Changing either requires a
 * coordinated update on L1, L2, and here. `check_constants.ts` asserts the hash matches.
 */
export const PORTAL_CONSTANT_SECRET = Fr.ZERO;
export const PORTAL_CONSTANT_SECRET_HASH = Fr.fromHexString(
  '0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250',
);

/**
 * Maximum number of notes a single frozen-notes refund proof can spend.
 */
export const MAX_FROZEN_NOTES_PER_REFUND = 10;
