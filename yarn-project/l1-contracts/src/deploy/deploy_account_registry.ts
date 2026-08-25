import type { Address, PublicClient, WalletClient } from 'viem';

import { AccountRegistryAbi, AccountRegistryBytecode, AccountRegistryLinkReferences } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { deploySIPAFactory } from './deploy_sipa_factory.js';
import { linkBytecode } from './link_bytecode.js';

export async function deployAccountRegistryAndSIPAFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  verifier: Address,
  domainOwner: Address,
  accountFactory: Address,
): Promise<{ accountRegistry: Address; sipaFactory: Address }> {
  const sipaFactory = await deploySIPAFactory(walletClient, publicClient);
  const accountRegistryBytecode = linkBytecode(AccountRegistryBytecode, AccountRegistryLinkReferences, {
    SIPAFactory: sipaFactory,
  });
  // Payment policy (fee token, floor, fee, beneficiary allowlist) lives in a separate RegistrationController contract the
  // caller deploys and blesses via `setRegistrationController`; the registry ctor is payment-agnostic.
  const accountRegistry = await deployContract(
    walletClient,
    publicClient,
    AccountRegistryAbi,
    accountRegistryBytecode,
    [verifier, domainOwner, accountFactory],
  );
  return { accountRegistry, sipaFactory };
}
