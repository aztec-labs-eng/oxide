import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS } from '@aztec-labs/constants';
import {
  type ContractInstanceWithAddress,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';
import {
  DelayedPublicMutableValues,
  DelayedPublicMutableValuesWithHash,
} from '@aztec-labs/stdlib/delayed-public-mutable';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';

import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { TOKEN_UPDATE_DELAY } from '@oxide/oxide-lib/oxide_constants.gen.js';
import {
  type OxideTokenImmutables,
  computeTokenImmutablesHash,
  tokenImmutablesAbiArg,
} from '@oxide/oxide-lib/token_immutables.js';

/** The token instance that `immutables` commit to. */
export async function predictOxideTokenInstance(
  immutables: OxideTokenImmutables,
): Promise<ContractInstanceWithAddress> {
  return await getContractInstanceFromInstantiationParams(OxideTokenContract.artifact, {
    salt: Fr.ZERO,
    immutablesHash: await computeTokenImmutablesHash(immutables),
  });
}

/**
 * Registers the token at `address` and stores its immutables.
 *
 * Throws if the immutables do not give `address`.
 */
export async function registerOxideToken(
  wallet: Wallet,
  immutables: OxideTokenImmutables,
  address: AztecAddress,
): Promise<OxideTokenContract> {
  const instance = await predictOxideTokenInstance(immutables);
  if (!instance.address.equals(address)) {
    throw new Error(`Token immutables give ${instance.address.toString()}, not the token ${address.toString()}`);
  }
  await wallet.registerContract(instance, OxideTokenContract.artifact);
  const token = OxideTokenContract.at(instance.address, wallet);
  await token.methods.store_immutables(tokenImmutablesAbiArg(immutables)).simulate({ from: NO_FROM });
  return token;
}

/**
 * Publishes the token and locks its class-update delay.
 *
 * It then stores the immutables, like {@link registerOxideToken}.
 */
export async function publishOxideToken(
  wallet: Wallet,
  immutables: OxideTokenImmutables,
  from: AztecAddress,
): Promise<OxideTokenContract> {
  const publish = OxideTokenContract.deploy(wallet, {
    salt: Fr.ZERO,
    immutablesHash: await computeTokenImmutablesHash(immutables),
    universalDeploy: true,
  });
  const token = await publish.register();
  await new BatchCall(wallet, [publish, token.methods.lock_update_delay()]).send({ from });
  await token.methods.store_immutables(tokenImmutablesAbiArg(immutables)).simulate({ from: NO_FROM });
  return token;
}

/** Whether the token's class-update delay is `TOKEN_UPDATE_DELAY`. */
export async function isOxideTokenLocked(
  node: Pick<AztecNode, 'getPublicStorageAt'>,
  token: AztecAddress,
): Promise<boolean> {
  const registry = AztecAddress.fromNumberUnsafe(CONTRACT_INSTANCE_REGISTRY_CONTRACT_ADDRESS);
  const { delayedPublicMutableSlot } = await DelayedPublicMutableValuesWithHash.getContractUpdateSlots(token);
  const values = await DelayedPublicMutableValues.readFromTree(delayedPublicMutableSlot, slot =>
    node.getPublicStorageAt('latest', registry, slot),
  );
  return values.sdc.post === BigInt(TOKEN_UPDATE_DELAY);
}
