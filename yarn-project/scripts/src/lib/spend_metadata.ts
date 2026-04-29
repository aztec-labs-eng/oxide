import { SchnorrAccountContract } from '@aztec/accounts/schnorr';
import { GrumpkinScalar } from '@aztec/aztec.js/fields';
import { deriveKeys } from '@aztec/aztec.js/keys';
import { CompleteAddress, getContractInstanceFromInstantiationParams } from '@aztec/stdlib/contract';
import { deriveSigningKey } from '@aztec/stdlib/keys';
import type { TxHash } from '@aztec/stdlib/tx';
import type { SpendMetadata } from '@oxide/tee/token_operations_collector.js';

import { load as loadAccount } from './account_store.js';

/**
 * Builds the metadata the TEE signer needs to validate a spent note: the owner's
 * address-preimage and master nullifier secret key, plus the creation tx hash.
 */
export async function buildSpendMetadataFor(alias: string, creationTxHash: TxHash): Promise<SpendMetadata> {
  const stored = loadAccount(alias);
  const keys = await deriveKeys(stored.secret);
  const signingKey: GrumpkinScalar = deriveSigningKey(stored.secret);

  const accountContract = new SchnorrAccountContract(signingKey);
  const init = (await accountContract.getInitializationFunctionAndArgs()) ?? {
    constructorName: undefined,
    constructorArgs: undefined,
  };
  const artifact = await accountContract.getContractArtifact();
  const instance = await getContractInstanceFromInstantiationParams(artifact, {
    constructorArtifact: init.constructorName,
    constructorArgs: init.constructorArgs,
    salt: stored.salt,
    publicKeys: keys.publicKeys,
  });
  const ownerAddressPreimage = await CompleteAddress.fromSecretKeyAndInstance(stored.secret, instance);

  return {
    creationTxHash,
    ownerAddressPreimage,
    masterNullifierSecretKey: keys.masterNullifierHidingKey,
  };
}
