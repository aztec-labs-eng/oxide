import type { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { TxHash } from '@aztec/stdlib/tx';

import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';

/**
 * Derive an L2 recipient's address preimage (`CompleteAddress`) and master tagging secret key (`tsk_m`)
 * from its persisted `(secret, salt)`. The deposit-side refund circuits (`frozen_deposit_refund`,
 * `unprocessed_deposit_refund`) take both: the address preimage proves the recipient hash, and
 * `tsk_m` signs the second-factor digest the TEE verifies under the recipient's `tpk_m`.
 */
export async function recipientKeysFor(stored: {
  secret: Fr;
  salt: Fr;
}): Promise<{ addressPreimage: CompleteAddress; masterTaggingSecretKey: GrumpkinScalar }> {
  const meta = await buildSpendMetadata({
    secret: stored.secret,
    salt: stored.salt,
    signingKey: deriveSchnorrSigningKey(stored.secret),
    creationTxHash: TxHash.zero(),
  });
  return { addressPreimage: meta.ownerAddressPreimage, masterTaggingSecretKey: meta.masterTaggingSecretKey };
}
