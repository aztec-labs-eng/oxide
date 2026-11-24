import type { Address, PublicClient, WalletClient } from 'viem';

import { updateAccountMetadataRegistry, updateResolver } from '../name_registry.js';
import { deployAccountMetadataRegistry } from './deploy_account_metadata_registry.js';
import { deployNamePortal } from './deploy_name_portal.js';
import { deployNameRegistry } from './deploy_name_registry.js';
import { deployDepositSIPAFactory, deployRegistrationSIPAFactory } from './deploy_sipa_factory.js';
import { deploySIPAResolver } from './deploy_sipa_resolver.js';

/**
 * A fresh name-resolution stack: a new `NameRegistry`, its `NamePortal` on `aztecRegistry` and `accountFactory`, the
 * deposit and the registration SIPA factories on `forwardingTable`, the `AccountMetadataRegistry`, and the
 * `SIPAResolver` module bound to `verifier` and to the deposit factory, with the new registry pointed at the metadata
 * registry and the resolver. The registration factory registers accounts of `accountFactory` and notifies through the
 * new portal. The table's owner lists the factories in its rows after this returns.
 *
 * Each pointer write goes to the registry this function deploys, and it goes unconditionally. A caller that must keep
 * a registry which an earlier generation still reads cannot come through here, because it decides each pointer
 * itself. The deployment-env step is that caller.
 */
export async function deployNameRegistryStack(
  walletClient: WalletClient,
  publicClient: PublicClient,
  args: {
    verifier: Address;
    domainOwner: Address;
    forwardingTable: Address;
    accountFactory: Address;
    aztecRegistry: Address;
  },
): Promise<{
  nameRegistry: Address;
  namePortal: Address;
  accountMetadataRegistry: Address;
  depositSIPAFactory: Address;
  registrationSIPAFactory: Address;
  sipaResolver: Address;
}> {
  const { verifier, domainOwner, forwardingTable, accountFactory, aztecRegistry } = args;
  const deployer = walletClient.account?.address;
  if (!deployer) {
    throw new Error('walletClient has no account to deploy the NameRegistry stack from');
  }

  const nameRegistry = await deployNameRegistry(walletClient, publicClient, deployer, domainOwner);
  const namePortal = await deployNamePortal(walletClient, publicClient, nameRegistry, aztecRegistry, accountFactory);
  const depositSIPAFactory = await deployDepositSIPAFactory(walletClient, publicClient, forwardingTable);
  const registrationSIPAFactory = await deployRegistrationSIPAFactory(walletClient, publicClient, {
    accountFactory,
    nameRegistry,
    namePortal,
    forwardingTable,
  });
  const accountMetadataRegistry = await deployAccountMetadataRegistry(walletClient, publicClient, nameRegistry);
  const sipaResolver = await deploySIPAResolver(walletClient, publicClient, nameRegistry, depositSIPAFactory, verifier);

  await updateAccountMetadataRegistry(walletClient, publicClient, nameRegistry, accountMetadataRegistry);
  await updateResolver(walletClient, publicClient, nameRegistry, sipaResolver);

  return {
    nameRegistry,
    namePortal,
    accountMetadataRegistry,
    depositSIPAFactory,
    registrationSIPAFactory,
    sipaResolver,
  };
}
