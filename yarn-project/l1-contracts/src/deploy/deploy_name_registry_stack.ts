import type { Address, PublicClient, WalletClient } from 'viem';

import { updateAccountMetadataRegistry, updateResolver } from '../name_registry.js';
import { deployAccountMetadataRegistry } from './deploy_account_metadata_registry.js';
import { deployNameRegistry } from './deploy_name_registry.js';
import { deploySIPAFactory } from './deploy_sipa_factory.js';
import { deploySIPAResolver } from './deploy_sipa_resolver.js';

/**
 * Deploys the name-resolution stack: the permanent `SIPAFactory` and `NameRegistry` (both owned by the deployer),
 * the replaceable `AccountMetadataRegistry` and the `SIPAResolver` module bound to `verifier`, then points the name
 * registry at the last two. The registration controller is deployed and blessed separately, and each rollup
 * version's intent implementations are blessed on the factory by the per-version deploy that creates its Pool.
 */
export async function deployNameRegistryStack(
  walletClient: WalletClient,
  publicClient: PublicClient,
  verifier: Address,
  domainOwner: Address,
): Promise<{ nameRegistry: Address; accountMetadataRegistry: Address; sipaFactory: Address; sipaResolver: Address }> {
  const deployer = walletClient.account?.address;
  if (!deployer) {
    throw new Error('walletClient has no account to deploy the NameRegistry stack from');
  }

  const sipaFactory = await deploySIPAFactory(walletClient, publicClient, deployer);
  const nameRegistry = await deployNameRegistry(walletClient, publicClient, deployer, domainOwner);
  const accountMetadataRegistry = await deployAccountMetadataRegistry(walletClient, publicClient, nameRegistry);
  const sipaResolver = await deploySIPAResolver(walletClient, publicClient, nameRegistry, sipaFactory, verifier);

  await updateAccountMetadataRegistry(walletClient, publicClient, nameRegistry, accountMetadataRegistry);
  await updateResolver(walletClient, publicClient, nameRegistry, sipaResolver);

  return { nameRegistry, accountMetadataRegistry, sipaFactory, sipaResolver };
}
