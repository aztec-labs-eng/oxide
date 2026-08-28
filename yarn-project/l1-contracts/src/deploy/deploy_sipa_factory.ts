import type { Address, PublicClient, WalletClient } from 'viem';

import { SIPAFactoryAbi, SIPAFactoryBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export function deploySIPAFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  owner: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, SIPAFactoryAbi, SIPAFactoryBytecode, [owner]);
}
