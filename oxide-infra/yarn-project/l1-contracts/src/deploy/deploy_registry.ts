import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistryAbi, RegistryBytecode, RegistryLinkReferences } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { deploySIPAFactory } from './deploy_sipa_factory.js';
import { linkBytecode } from './link_bytecode.js';

export async function deployRegistry(
  walletClient: WalletClient,
  publicClient: PublicClient,
  verifier: Address,
  domainOwner: Address,
): Promise<Address> {
  const factoryAddress = await deploySIPAFactory(walletClient, publicClient);
  const registryBytecode = linkBytecode(RegistryBytecode, RegistryLinkReferences, {
    SIPAFactory: factoryAddress,
  });
  return deployContract(walletClient, publicClient, RegistryAbi, registryBytecode, [verifier, domainOwner]);
}
