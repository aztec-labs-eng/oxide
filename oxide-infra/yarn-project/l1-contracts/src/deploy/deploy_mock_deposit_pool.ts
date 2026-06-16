import type { Address, PublicClient, WalletClient } from 'viem';

import { MockDepositPoolAbi, MockDepositPoolBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export function deployMockDepositPool(
  walletClient: WalletClient,
  publicClient: PublicClient,
  rollupVersion: number,
): Promise<Address> {
  return deployContract(walletClient, publicClient, MockDepositPoolAbi, MockDepositPoolBytecode, [rollupVersion]);
}
