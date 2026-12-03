// The enclave L1 address derivation that clients and the registrar use. The rest of this module is in `@oxide/oxide-lib-tee/attestation/user_data.js`, which this module re-exports.
// The enclave does not use this code, so a change here does not change the enclave PCR0.
import type { EthAddress } from '@aztec-labs/stdlib/block';

import type { BlsPublicKey } from '@oxide/oxide-lib-tee/bls.js';

export * from '@oxide/oxide-lib-tee/attestation/user_data.js';

/**
 * Derive an enclave's L1 eth address from its attested BLS pubkey. Mirrors `BlsSignatureLib.teeAddress`:
 * `address(uint160(uint256(keccak256(pubKey))))`. This is the `TeeRegistry`'s key for the enclave, and the identity
 * that the fleet router addresses sealed calls by.
 */
export function ethAddressFromBlsPublicKey(publicKey: BlsPublicKey): EthAddress {
  return publicKey.toEthAddress();
}
