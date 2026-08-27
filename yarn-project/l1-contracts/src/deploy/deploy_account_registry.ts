import type { Address, PublicClient, WalletClient } from 'viem';

import { addSipaResolver, transferDomainOwnership } from '../account_registry.js';
import { AccountRegistryAbi, AccountRegistryBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { deploySIPAFactory } from './deploy_sipa_factory.js';
import { deploySIPAResolver } from './deploy_sipa_resolver.js';

/**
 * Deploys the SIPA name-resolution stack: the permanent `SIPAFactory` (which deploys the intent implementations) and
 * `AccountRegistry`, plus the swappable `SIPAResolver` module bound to `verifier`, appended as the registry's first
 * listed (and default) module.
 *
 * The registry is constructed with the deployer as its initial `domainOwner` so the `addSIPAResolver` call needs
 * no funded domain-owner account; the role is handed to `domainOwner` afterwards.
 *
 * Payment policy (fee token, floor, fee, beneficiary allowlist) lives in a separate RegistrationController contract
 * the caller deploys and blesses via `setRegistrationController`; the registry ctor is payment-agnostic.
 */
export async function deployAccountRegistryStack(
  walletClient: WalletClient,
  publicClient: PublicClient,
  verifier: Address,
  domainOwner: Address,
  accountFactory: Address,
): Promise<{ accountRegistry: Address; sipaFactory: Address; sipaResolver: Address }> {
  const deployer = walletClient.account?.address;
  if (!deployer) {
    throw new Error('walletClient has no account to deploy the AccountRegistry stack from');
  }

  const accountRegistry = await deployContract(
    walletClient,
    publicClient,
    AccountRegistryAbi,
    AccountRegistryBytecode,
    [deployer, accountFactory],
  );
  // After the registry: the factory bakes it into the registration implementation.
  const sipaFactory = await deploySIPAFactory(walletClient, publicClient, accountRegistry);
  const sipaResolver = await deploySIPAResolver(walletClient, publicClient, accountRegistry, sipaFactory, verifier);

  await addSipaResolver(walletClient, publicClient, accountRegistry, sipaResolver);
  if (domainOwner.toLowerCase() !== deployer.toLowerCase()) {
    await transferDomainOwnership(walletClient, publicClient, accountRegistry, domainOwner);
  }
  return { accountRegistry, sipaFactory, sipaResolver };
}
