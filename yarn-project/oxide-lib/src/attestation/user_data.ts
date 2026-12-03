// The enclave L1 address derivation that clients and the registrar use. The rest of this module is in `@oxide/oxide-lib-tee/attestation/user_data.js`, which this module re-exports.
// The enclave does not use this code, so a change here does not change the enclave PCR0.
import { EthAddress } from '@aztec-labs/stdlib/block';

import type { UserData } from '@oxide/oxide-lib-tee/attestation/user_data.js';
import { decodeEnclaveKeys, ethAddressFromL1SigningKey } from '@oxide/oxide-lib-tee/enclave_keys.js';

export * from '@oxide/oxide-lib-tee/attestation/user_data.js';

/**
 * The enclave's L1 eth address: the address of the L1 signing key in its attested `user_data`. It is the
 * `TeeRegistry`'s key for the enclave, and the identity that the fleet router addresses sealed calls by.
 */
export function ethAddressFromUserData(userData: UserData): EthAddress {
  return ethAddressFromL1SigningKey(decodeEnclaveKeys(userData.keys).l1Signing);
}
