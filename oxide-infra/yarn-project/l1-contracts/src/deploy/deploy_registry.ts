import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistryAbi, RegistryBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export function deployRegistry(
  walletClient: WalletClient,
  publicClient: PublicClient,
  verifier: Address,
  domainOwner: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistryAbi, RegistryBytecode, [verifier, domainOwner]);
}
