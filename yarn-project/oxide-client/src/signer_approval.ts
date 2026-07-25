import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { BlockHash } from '@aztec/stdlib/block';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import type { PublicDataWitness } from '@aztec/stdlib/trees';

import { computeSignerApprovalLeafSlot } from '@oxide/oxide-lib/hash.js';
import type { SecpPublicKey } from '@oxide/oxide-lib/types.js';

/**
 * Public-data inclusion proof showing `publicKey` is registered in the token's `approved_signers` map at
 * `referenceBlock`.
 */
export async function fetchSignerApprovalWitness(
  node: AztecNode,
  tokenAddress: AztecAddress,
  publicKey: SecpPublicKey,
  referenceBlock: BlockHash,
): Promise<PublicDataWitness> {
  const leafSlot = await computeSignerApprovalLeafSlot(tokenAddress, publicKey);
  const witness = await node.getPublicDataWitness(referenceBlock, leafSlot);
  if (!witness) {
    throw new Error(
      `No public data witness for signer approval slot ${leafSlot} (signer pubkey x=${publicKey.x}, y=${publicKey.y})` +
        ` at block ${referenceBlock}`,
    );
  }
  return witness;
}
