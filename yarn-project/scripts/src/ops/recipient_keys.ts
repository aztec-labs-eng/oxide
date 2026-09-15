import type { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { deriveKeys } from '@aztec/aztec.js/keys';

import { getPasskeyTestAccountData } from '@oxide/deploy-lib/passkey_test_account/index.js';
import type { PasskeyAccount } from '@oxide/oxide-lib/passkey.js';

/**
 * The L2 recipient arguments of a deposit refund for a stored alias: the passkey handle of its passkey test account
 * and its master nullifier hiding key. Spread into the `refundFrozenDeposit` / `refundUnprocessedDeposit` args.
 */
export async function recipientKeysFor(stored: { secret: Fr; salt: Fr }): Promise<{
  l2Recipient: PasskeyAccount;
  l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
}> {
  const { account } = await getPasskeyTestAccountData(stored.secret, stored.salt);
  const { masterNullifierHidingSecretKey } = await deriveKeys(stored.secret);
  return { l2Recipient: account, l2RecipientMasterNullifierHidingKey: masterNullifierHidingSecretKey };
}
