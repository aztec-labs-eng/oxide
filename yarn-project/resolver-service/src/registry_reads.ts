import { type ResolverSignupArg, type UserArg, getUser, readResolver, readUserAddress } from '@oxide/l1-contracts';

import { type Address, type Hex, type PublicClient, zeroAddress } from 'viem';

/** The user plus the resolver entry their name points at — everything needed to derive a SIPA. */
export type NameRegistration = {
  userAddress: Address;
  user: UserArg;
  resolver: ResolverSignupArg;
};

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
  const resolver = await readResolver(publicClient, registry, user.resolver);
  return { userAddress, user, resolver };
}
