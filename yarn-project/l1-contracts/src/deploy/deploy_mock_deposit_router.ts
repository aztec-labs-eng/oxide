import type { Address, PublicClient, WalletClient } from 'viem';

import { MockDepositRouterAbi, MockDepositRouterBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export function deployMockDepositRouter(
  walletClient: WalletClient,
  publicClient: PublicClient,
  rollupVersion: bigint,
): Promise<Address> {
  return deployContract(walletClient, publicClient, MockDepositRouterAbi, MockDepositRouterBytecode, [rollupVersion]);
}
