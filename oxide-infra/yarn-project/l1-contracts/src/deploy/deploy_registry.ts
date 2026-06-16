import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistryAbi, RegistryBytecode, RegistryLinkReferences } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { deployStealthDepositFactory } from './deploy_stealth_deposit_factory.js';
import { linkBytecode } from './link_bytecode.js';

export async function deployRegistry(
  walletClient: WalletClient,
  publicClient: PublicClient,
  verifier: Address,
  domainOwner: Address,
): Promise<Address> {
  const factoryAddress = await deployStealthDepositFactory(walletClient, publicClient);
  const registryBytecode = linkBytecode(RegistryBytecode, RegistryLinkReferences, {
    StealthDepositFactory: factoryAddress,
  });
  return deployContract(walletClient, publicClient, RegistryAbi, registryBytecode, [verifier, domainOwner]);
}
