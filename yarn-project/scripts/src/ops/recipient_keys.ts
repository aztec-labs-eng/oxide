import type { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { TxHash } from '@aztec/stdlib/tx';

import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';

export async function recipientKeysFor(stored: { secret: Fr; salt: Fr }): Promise<{
  addressPreimage: CompleteAddress;
  masterFallbackSecretKey: GrumpkinScalar;
  masterNullifierHidingKey: GrumpkinScalar;
}> {
  const meta = await buildSpendMetadata({
    secret: stored.secret,
    salt: stored.salt,
    signingKey: deriveSchnorrSigningKey(stored.secret),
    creationTxHash: TxHash.zero(),
  });
  return {
    addressPreimage: meta.ownerAddressPreimage,
    masterFallbackSecretKey: meta.masterFallbackSecretKey,
    masterNullifierHidingKey: meta.masterNullifierHidingKey,
  };
}
