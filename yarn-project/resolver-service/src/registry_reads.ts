import {
  type ResolverOperatorArg,
  type UserRecordArg,
  getUserRecord,
  hasUserRecord,
  readAccountMetadataRegistry,
  readResolverOperator,
  readUserAddress,
} from '@oxide/l1-contracts';

import { type Address, type Hex, type PublicClient, parseAbi, zeroAddress } from 'viem';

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

const PORTAL_ABI = parseAbi([
  'function $frozen() view returns (bool)',
  'function ROLLUP_VERSION() view returns (uint256)',
  'function ROLLUP() view returns (address)',
  'function REGISTRY() view returns (address)',
]);

const AZTEC_REGISTRY_ABI = parseAbi(['function getCanonicalRollup() view returns (address)']);

/** Why no sweep could deposit a SIPA for `rollupVersion` at `portal`, or undefined if one could. */
export async function undepositableReason(
  publicClient: PublicClient,
  portal: Address,
  rollupVersion: bigint,
): Promise<string | undefined> {
  const [frozen, portalVersion, rollup, registry] = await Promise.all([
    publicClient.readContract({ address: portal, abi: PORTAL_ABI, functionName: '$frozen' }),
    publicClient.readContract({ address: portal, abi: PORTAL_ABI, functionName: 'ROLLUP_VERSION' }),
    publicClient.readContract({ address: portal, abi: PORTAL_ABI, functionName: 'ROLLUP' }),
    publicClient.readContract({ address: portal, abi: PORTAL_ABI, functionName: 'REGISTRY' }),
  ]);
  if (frozen) {
    return `${portal} is frozen`;
  }
  if (portalVersion !== rollupVersion) {
    return `the user record names rollup version ${rollupVersion}, but ${portal} serves ${portalVersion}`;
  }
  const canonical = await publicClient.readContract({
    address: registry,
    abi: AZTEC_REGISTRY_ABI,
    functionName: 'getCanonicalRollup',
  });
  if (canonical.toLowerCase() !== rollup.toLowerCase()) {
    return `the rollup of ${portal} is no longer canonical`;
  }
  return undefined;
}
