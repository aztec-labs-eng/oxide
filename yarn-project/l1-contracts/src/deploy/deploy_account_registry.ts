import { type Address, type PublicClient, type WalletClient, getContractAddress } from 'viem';

import { AccountRegistryAbi, AccountRegistryBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { deploySIPAFactory } from './deploy_sipa_factory.js';
import { deploySIPAResolver } from './deploy_sipa_resolver.js';

/**
 * Deploys the SIPA name-resolution stack: the permanent `SIPAFactory` (which deploys the intent implementations) and
 * `AccountRegistry`, plus the swappable `SIPAResolver` module bound to `verifier`, wired in as the registry's initial
 * resolver.
 *
 * The registry constructor takes the initial resolver and the resolver constructor takes the registry, so the
 * resolver is deployed first against the registry's precomputed CREATE address (deployer nonce + 1).
 *
 * Payment policy (fee token, floor, fee, beneficiary allowlist), owner consent, and the 4337 account factory live in
 * a separate RegistrationController contract the caller deploys and blesses via `updateRegistrationController`; the
 * registry ctor is a pure name/key directory.
 *
 * `sipaFactoryOwner` may bless later intent implementations on the factory. It must be chosen deliberately per
 * environment: a cold key in production (see `deploySIPAFactory`), the deployer in tests.
 */
export async function deployAccountRegistryStack(
  walletClient: WalletClient,
  publicClient: PublicClient,
  verifier: Address,
  domainOwner: Address,
  sipaFactoryOwner: Address,
): Promise<{ accountRegistry: Address; sipaFactory: Address; sipaResolver: Address }> {
  const deployer = walletClient.account?.address;
  if (!deployer) {
    throw new Error('walletClient has no account to deploy the AccountRegistry stack from');
  }

  const sipaFactory = await deploySIPAFactory(walletClient, publicClient, sipaFactoryOwner);

  const nonce = await publicClient.getTransactionCount({ address: deployer });
  const predictedRegistry = getContractAddress({ from: deployer, nonce: BigInt(nonce + 1) });
  const sipaResolver = await deploySIPAResolver(walletClient, publicClient, predictedRegistry, sipaFactory, verifier);

  const accountRegistry = await deployContract(
    walletClient,
    publicClient,
    AccountRegistryAbi,
    AccountRegistryBytecode,
    [deployer, domainOwner, sipaResolver],
  );
  if (accountRegistry.toLowerCase() !== predictedRegistry.toLowerCase()) {
    throw new Error(
      `AccountRegistry landed at ${accountRegistry}, not the ${predictedRegistry} the resolver was built against ` +
        '(a concurrent tx from the deployer moved its nonce)',
    );
  }
  return { accountRegistry, sipaFactory, sipaResolver };
}
