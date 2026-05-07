import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import type { Fr } from '@aztec/foundation/curves/bn254';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { BlockHash } from '@aztec/stdlib/block';
import { computePublicDataTreeLeafSlot, deriveStorageSlotInMap } from '@aztec/stdlib/hash';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import type { PublicDataWitness } from '@aztec/stdlib/trees';

import { APPROVED_SIGNERS_STORAGE_SLOT } from '@oxide/tee/types.js';

/**
 * Fetches the public-data inclusion proof showing that the TEE signer with grumpkin pubkey
 * `(pubKeyX, pubKeyY)` is registered (value == 1) in the token's `approved_signers` map at
 * `referenceBlock`.
 */
export async function fetchSignerApprovalWitness(
  node: AztecNode,
  tokenAddress: AztecAddress,
  pubKeyX: Fr,
  pubKeyY: Fr,
  referenceBlock: BlockHash,
): Promise<PublicDataWitness> {
  const signerKey = await poseidon2Hash([pubKeyX, pubKeyY]);
  const innerStorageSlot = await deriveStorageSlotInMap(APPROVED_SIGNERS_STORAGE_SLOT, signerKey);
  const leafSlot = await computePublicDataTreeLeafSlot(tokenAddress, innerStorageSlot);
  const witness = await node.getPublicDataWitness(referenceBlock, leafSlot);
  if (!witness) {
    throw new Error(
      `No public data witness for signer approval slot ${leafSlot} (signer pubkey ${pubKeyX}, ${pubKeyY})` +
        ` at block ${referenceBlock}`,
    );
  }
  return witness;
}
