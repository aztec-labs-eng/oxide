import {
  type ResolverOperatorArg,
  type UserArg,
  getUser,
  readResolverOperator,
  readUserAddress,
} from '@oxide/l1-contracts';

import { type Address, type Hex, type PublicClient, zeroAddress } from 'viem';

/** The user plus the resolver-operator entry their name points at — everything needed to derive a SIPA. */
export type NameRegistration = {
  userAddress: Address;
  user: UserArg;
  resolverOperator: ResolverOperatorArg;
};

/** Reads the on-chain registry rows a user address points at. Undefined when the address holds no record. */
export async function readRegistrationByUser(
  publicClient: PublicClient,
  registry: Address,
  userAddress: Address,
): Promise<NameRegistration | undefined> {
  const user = await getUser(publicClient, registry, userAddress);
  // An address with no record reads back as an empty struct, whose name hash is zero.
  if (BigInt(user.nameHash) === 0n) {
    return undefined;
  }
  const resolverOperator = await readResolverOperator(publicClient, registry, user.resolverOperator);
  return { userAddress, user, resolverOperator };
}

/** Reads the on-chain registry rows a name points at. Throws if the name is unregistered. */
export async function readRegistration(
  publicClient: PublicClient,
  registry: Address,
  nameHash: Hex,
): Promise<NameRegistration> {
  const userAddress = await readUserAddress(publicClient, registry, nameHash);
  if (userAddress === zeroAddress) {
    throw new Error(`name not registered: ${nameHash}`);
  }
  const user = await getUser(publicClient, registry, userAddress);
  const resolverOperator = await readResolverOperator(publicClient, registry, user.resolverOperator);
  return { userAddress, user, resolverOperator };
}
