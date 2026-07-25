import { SchnorrAccountContract, SchnorrInitializerlessAccountContract } from '@aztec/accounts/schnorr';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { deriveKeys } from '@aztec/aztec.js/keys';
import { CompleteAddress, getContractInstanceFromInstantiationParams } from '@aztec/stdlib/contract';
import type { TxHash } from '@aztec/stdlib/tx';

import type { SpendMetadata } from './token_operations_collector.js';

/** Builds the metadata the TEE signer needs to validate a note spent by a Schnorr account. */
export async function buildSpendMetadata(input: {
  secret: Fr;
  salt: Fr;
  signingKey: GrumpkinScalar;
  creationTxHash: TxHash;
  /** True for `schnorr_initializerless` accounts (v5 genesis funded accounts): they have no
   *  constructor, so their address preimage derives from the initializerless contract class. */
  initializerless?: boolean;
}): Promise<SpendMetadata> {
  const keys = await deriveKeys(input.secret);

  const accountContract = input.initializerless
    ? new SchnorrInitializerlessAccountContract(input.signingKey)
    : new SchnorrAccountContract(input.signingKey);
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
    // Initializerless accounts carry their signing key in the immutablesHash rather than a constructor; mirror
    // `getAccountContractAddress` here or the derived owner address won't match the note.
    immutablesHash: await accountContract.getImmutablesHash(),
  });
  const ownerAddressPreimage = await CompleteAddress.fromSecretKeyAndInstance(input.secret, instance);

  return {
    creationTxHash: input.creationTxHash,
    ownerAddressPreimage,
    masterNullifierHidingKey: keys.masterNullifierHidingSecretKey,
    masterTaggingSecretKey: keys.masterTaggingSecretKey,
  };
}
