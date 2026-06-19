import {
  type RegistryResolver,
  type RegistryUser,
  readResolver,
  readUser,
  readUserIdentifier,
} from '@oxide/l1-contracts';

import { type Address, type Hex, type PublicClient, zeroHash } from 'viem';

/** The user plus the resolver entry their name points at — everything needed to derive a SIPA. */
export type NameRegistration = {
  userIdentifier: Hex;
  user: RegistryUser;
  resolver: RegistryResolver;
};

/** Reads the on-chain registry rows a name points at. Throws if the name is unregistered. */
export async function readRegistration(
  publicClient: PublicClient,
  registry: Address,
  nameHash: Hex,
): Promise<NameRegistration> {
  const userIdentifier = await readUserIdentifier(publicClient, registry, nameHash);
  if (userIdentifier === zeroHash) {
    throw new Error(`name not registered: ${nameHash}`);
  }
  const user = await readUser(publicClient, registry, userIdentifier);
  const resolver = await readResolver(publicClient, registry, user.resolver);
  return { userIdentifier, user, resolver };
}
