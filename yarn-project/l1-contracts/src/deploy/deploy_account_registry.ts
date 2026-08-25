import type { Address, PublicClient, WalletClient } from 'viem';

import {
  AccountRegistryAbi,
  AccountRegistryBytecode,
  AccountRegistryLinkReferences,
  DepositSIPAAbi,
  DepositSIPABytecode,
} from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { deploySIPAFactory } from './deploy_sipa_factory.js';
import { linkBytecode } from './link_bytecode.js';

export async function deployAccountRegistryAndSIPAFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  verifier: Address,
  domainOwner: Address,
  accountFactory: Address,
): Promise<{ accountRegistry: Address; sipaFactory: Address; depositSIPAImplementation: Address }> {
  const sipaFactory = await deploySIPAFactory(walletClient, publicClient);
  const depositSIPAImplementation = await deployContract(
    walletClient,
    publicClient,
    DepositSIPAAbi,
    DepositSIPABytecode,
  );
  const accountRegistryBytecode = linkBytecode(AccountRegistryBytecode, AccountRegistryLinkReferences, {
    SIPAFactory: sipaFactory,
  });
  const accountRegistry = await deployContract(
    walletClient,
    publicClient,
    AccountRegistryAbi,
    accountRegistryBytecode,
    [verifier, domainOwner, accountFactory, depositSIPAImplementation],
  );
  return { accountRegistry, sipaFactory, depositSIPAImplementation };
}
