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
  feeBeneficiary: Address,
  feeToken: Address,
  registrationMin: bigint,
  registrationFee: bigint,
): Promise<{ accountRegistry: Address; sipaFactory: Address }> {
  const sipaFactory = await deploySIPAFactory(walletClient, publicClient);
  const accountRegistryBytecode = linkBytecode(AccountRegistryBytecode, AccountRegistryLinkReferences, {
    SIPAFactory: sipaFactory,
  });
  const accountRegistry = await deployContract(
    walletClient,
    publicClient,
    AccountRegistryAbi,
    accountRegistryBytecode,
    [verifier, domainOwner, accountFactory, feeBeneficiary, feeToken, registrationMin, registrationFee],
  );
  return { accountRegistry, sipaFactory };
}
