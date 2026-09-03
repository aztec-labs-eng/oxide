import {
  type ResolverOperatorArg,
  type UserRecordArg,
  getUserRecord,
  hasUserRecord,
  readAccountMetadataRegistry,
  readResolverOperator,
  readUserAddress,
} from '@oxide/l1-contracts';

import { type Address, type Hex, type PublicClient, zeroAddress } from 'viem';

/** The user record plus the resolver-operator entry their name points at — everything needed to derive a SIPA. */
export type NameRegistration = {
  userAddress: Address;
  user: UserRecordArg;
  resolverOperator: ResolverOperatorArg;
};

/** Reads the rows a name points at: owner from the NameRegistry, record and operator entry from the metadata registry
 *  it points at. Throws if the name is unregistered or has no record there. */
export async function readRegistration(
  publicClient: PublicClient,
  nameRegistry: Address,
  nameHash: Hex,
): Promise<NameRegistration> {
  const userAddress = await readUserAddress(publicClient, nameRegistry, nameHash);
  if (userAddress === zeroAddress) {
    throw new Error(`name not registered: ${nameHash}`);
  }
  const metadataRegistry = await readAccountMetadataRegistry(publicClient, nameRegistry);
  if (!(await hasUserRecord(publicClient, metadataRegistry, userAddress))) {
    throw new Error(`name has no record in the current metadata registry: ${nameHash}`);
  }
  const user = await getUserRecord(publicClient, metadataRegistry, userAddress);
  const resolverOperator = await readResolverOperator(publicClient, metadataRegistry, user.resolverOperator);
  return { userAddress, user, resolverOperator };
}
