import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { Point } from '@aztec/foundation/curves/grumpkin';
import { CompleteAddress } from '@aztec/stdlib/contract';
import { computeAddress, deriveKeys } from '@aztec/stdlib/keys';

/**
 * Synthetic L2 account. Carries the two secrets the enclave demands proof of: the nullifier-hiding key (spend and
 * deposit nullifiers) and the tagging key (refund auth signatures).
 */
export interface SyntheticOwner {
  completeAddress: CompleteAddress;
  masterNullifierHidingKey: GrumpkinScalar;
  taggingSecretKey: GrumpkinScalar;
  tpkM: Point;
}

export async function makeSyntheticOwner(): Promise<SyntheticOwner> {
  const { masterNullifierHidingSecretKey, masterTaggingSecretKey, masterTaggingPublicKey, publicKeys } =
    await deriveKeys(Fr.random());
  const partialAddress = Fr.random();
  const address = await computeAddress(publicKeys, partialAddress);
  return {
    completeAddress: await CompleteAddress.create(address, publicKeys, partialAddress),
    masterNullifierHidingKey: masterNullifierHidingSecretKey,
    taggingSecretKey: masterTaggingSecretKey,
    tpkM: masterTaggingPublicKey,
  };
}
