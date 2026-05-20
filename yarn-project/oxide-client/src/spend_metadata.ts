import { SchnorrAccountContract } from '@aztec/accounts/schnorr';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { deriveKeys } from '@aztec/aztec.js/keys';
import { CompleteAddress, getContractInstanceFromInstantiationParams } from '@aztec/stdlib/contract';
import type { TxHash } from '@aztec/stdlib/tx';

import type { SpendMetadata } from './token_operations_collector.js';

/**
 * Builds the metadata the TEE signer needs to validate a spent note: the owner's
 * address-preimage and master nullifier hiding key, plus the creation tx hash.
 *
 * Callers are responsible for resolving `(secret, salt, signingKey)` from their
 * own account source (persistent store, test fixture, etc.) before calling this.
 */
export async function buildSpendMetadata(input: {
  secret: Fr;
  salt: Fr;
  signingKey: GrumpkinScalar;
  creationTxHash: TxHash;
}): Promise<SpendMetadata> {
  const keys = await deriveKeys(input.secret);

  const accountContract = new SchnorrAccountContract(input.signingKey);
  const init = (await accountContract.getInitializationFunctionAndArgs()) ?? {
    constructorName: undefined,
    constructorArgs: undefined,
  };
  const artifact = await accountContract.getContractArtifact();
  const instance = await getContractInstanceFromInstantiationParams(artifact, {
    constructorArtifact: init.constructorName,
    constructorArgs: init.constructorArgs,
    salt: input.salt,
    publicKeys: keys.publicKeys,
  });
  const ownerAddressPreimage = await CompleteAddress.fromSecretKeyAndInstance(input.secret, instance);

  return {
    creationTxHash: input.creationTxHash,
    ownerAddressPreimage,
    masterNullifierHidingKey: keys.masterNullifierHidingKey,
    masterTaggingSecretKey: keys.masterTaggingSecretKey,
  };
}
