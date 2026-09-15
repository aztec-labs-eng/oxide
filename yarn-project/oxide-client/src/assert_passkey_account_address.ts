import { type PasskeyAccount, computePasskeyAccountAddress } from '@oxide/oxide-lib/passkey.js';

import { PermanentError } from './errors.js';

/**
 * Check that `account.publicKeys`, `account.instance` and the signer's passkey hash to `account.address`, as the
 * refund circuits require. A mismatch can only come from bad caller data, so it is permanent.
 */
export async function assertPasskeyAccountAddress(account: PasskeyAccount): Promise<void> {
  const derived = await computePasskeyAccountAddress(account.publicKeys, account.instance, account.signer.publicKey);
  if (!derived.equals(account.address)) {
    throw new PermanentError(
      `Passkey account preimage hashes to ${derived}, expected ${account.address}: the public keys, instance or passkey do not belong to this account`,
    );
  }
}
