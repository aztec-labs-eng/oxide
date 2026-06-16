import type { Address, PublicClient, WalletClient } from 'viem';

import { StealthDepositFactoryAbi, StealthDepositFactoryBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export function deployStealthDepositFactory(walletClient: WalletClient, publicClient: PublicClient): Promise<Address> {
  return deployContract(walletClient, publicClient, StealthDepositFactoryAbi, StealthDepositFactoryBytecode);
}
