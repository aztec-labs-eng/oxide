import type { Fr, GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import { deriveKeys } from '@aztec-labs/aztec.js/keys';

import { getPasskeyTestAccountData } from '@oxide/deploy-lib/passkey_test_account/index.js';
import type { RefundOwner } from '@oxide/oxide-lib/migration_signature.js';

/**
 * The L2 recipient arguments of a deposit refund for a stored alias: the passkey handle of its passkey test account
 * and its master nullifier hiding key. Spread into the `refundFrozenDeposits` / `refundUnprocessedDeposit` args.
 */
export async function recipientKeysFor(stored: { secret: Fr; salt: Fr }): Promise<{
  l2Recipient: RefundOwner;
  l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
}> {
  const { account } = await getPasskeyTestAccountData(stored.secret, stored.salt);
  const { masterNullifierHidingSecretKey } = await deriveKeys(stored.secret);
  return { l2Recipient: account, l2RecipientMasterNullifierHidingKey: masterNullifierHidingSecretKey };
}
