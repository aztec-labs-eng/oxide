import {
  type ResolverOperatorArg,
  SIPA_V1_PROFILE_ID,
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
  if (user.profileId !== SIPA_V1_PROFILE_ID) {
    throw new Error(`unsupported resolution profile: ${user.profileId}`);
  }
  const resolverOperator = await readResolverOperator(publicClient, registry, user.resolverOperator, user.profileId);
  return { userAddress, user, resolverOperator };
}
