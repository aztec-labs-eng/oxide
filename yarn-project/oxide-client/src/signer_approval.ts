import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { BlockHash } from '@aztec/stdlib/block';
import { computePublicDataTreeLeafSlot, deriveStorageSlotInMap } from '@aztec/stdlib/hash';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import type { PublicDataWitness } from '@aztec/stdlib/trees';

import { APPROVED_SIGNERS_STORAGE_SLOT, type SecpPublicKey, splitSecpCoord } from '@oxide/oxide-lib/types.js';

/**
 * Fetches the public-data inclusion proof showing that the TEE signer with secp256k1 pubkey
 * `publicKey` is registered (value == 1) in the token's `approved_signers` map at
 * `referenceBlock`. The map key is `poseidon2_hash([x_hi, x_lo, y_hi, y_lo])` — the same four
 * (hi, lo) field halves the L2 contract writes from `consume_signer_registration`.
 */
export async function fetchSignerApprovalWitness(
  node: AztecNode,
  tokenAddress: AztecAddress,
  publicKey: SecpPublicKey,
  referenceBlock: BlockHash,
): Promise<PublicDataWitness> {
  const x = splitSecpCoord(publicKey.x);
  const y = splitSecpCoord(publicKey.y);
  const signerKey = await poseidon2Hash([x.hi, x.lo, y.hi, y.lo]);
  const innerStorageSlot = await deriveStorageSlotInMap(APPROVED_SIGNERS_STORAGE_SLOT, signerKey);
  const leafSlot = await computePublicDataTreeLeafSlot(tokenAddress, innerStorageSlot);
  const witness = await node.getPublicDataWitness(referenceBlock, leafSlot);
  if (!witness) {
    throw new Error(
      `No public data witness for signer approval slot ${leafSlot} (signer pubkey x=${publicKey.x}, y=${publicKey.y})` +
        ` at block ${referenceBlock}`,
    );
  }
  return witness;
}
