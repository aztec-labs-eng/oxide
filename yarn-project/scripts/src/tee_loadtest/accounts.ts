import { Fr, type GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { CompleteAddress } from '@aztec-labs/stdlib/contract';
import { computeAddress, deriveKeys } from '@aztec-labs/stdlib/keys';

import { StubPasskeySigner } from '@oxide/deploy-lib/passkey_test_account/index.js';
import { type AccountInstancePreimage, computePasskeyPartialAddress } from '@oxide/oxide-lib/account_address.js';

/**
 * Synthetic L2 account. Carries the two secrets the enclave demands proof of: the nullifier-hiding key (spend and
 * deposit nullifiers) and the passkey (refund authorization).
 */
export interface SyntheticOwner {
  completeAddress: CompleteAddress;
  masterNullifierHidingKey: GrumpkinScalar;
  instance: AccountInstancePreimage;
  passkeyPrivateKey: bigint;
}

export async function makeSyntheticOwner(): Promise<SyntheticOwner> {
  const { masterNullifierHidingSecretKey, publicKeys } = await deriveKeys(Fr.random());
  const passkey = StubPasskeySigner.random();
  const instance: AccountInstancePreimage = {
    contractClassId: Fr.random(),
    salt: Fr.random(),
    initializationHash: Fr.ZERO,
    deployer: AztecAddress.ZERO,
  };
  const partialAddress = await computePasskeyPartialAddress(instance, passkey.publicKey);
  const address = await computeAddress(publicKeys, partialAddress);
  return {
    completeAddress: await CompleteAddress.create(address, publicKeys, partialAddress),
    masterNullifierHidingKey: masterNullifierHidingSecretKey,
    instance,
    passkeyPrivateKey: passkey.privateScalar,
  };
}

/** The signer of `owner`'s passkey. */
export function ownerPasskey(owner: SyntheticOwner): StubPasskeySigner {
  return StubPasskeySigner.fromPrivateKey(owner.passkeyPrivateKey);
}
