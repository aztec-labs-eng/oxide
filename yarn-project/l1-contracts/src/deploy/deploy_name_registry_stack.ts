import type { Address, PublicClient, WalletClient } from 'viem';

import { updateAccountMetadataRegistry, updateResolver } from '../name_registry.js';
import { deployAccountMetadataRegistry } from './deploy_account_metadata_registry.js';
import { deployNameRegistry } from './deploy_name_registry.js';
import { deploySIPAFactory } from './deploy_sipa_factory.js';
import { deploySIPAResolver } from './deploy_sipa_resolver.js';

/**
 * Deploys the name-resolution stack: the permanent `NameRegistry` (owned by the deployer) and `SIPAFactory`, the
 * replaceable `AccountMetadataRegistry` and the `SIPAResolver` module bound to `verifier`, then points the name
 * registry at the last two. The registry comes first because the factory's SIPA implementations pin it — a SIPA
 * reads its deposit pool and fee store there rather than carrying either. The registration controller, the fee
 * store, and each version's deposit pool are wired separately.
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

  const nameRegistry = await deployNameRegistry(walletClient, publicClient, deployer, domainOwner);
  const sipaFactory = await deploySIPAFactory(walletClient, publicClient, nameRegistry);
  const accountMetadataRegistry = await deployAccountMetadataRegistry(walletClient, publicClient, nameRegistry);
  const sipaResolver = await deploySIPAResolver(walletClient, publicClient, nameRegistry, sipaFactory, verifier);

  await updateAccountMetadataRegistry(walletClient, publicClient, nameRegistry, accountMetadataRegistry);
  await updateResolver(walletClient, publicClient, nameRegistry, sipaResolver);

  return { nameRegistry, accountMetadataRegistry, sipaFactory, sipaResolver };
}
