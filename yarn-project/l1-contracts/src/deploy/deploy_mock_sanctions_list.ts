import type { Address, PublicClient, WalletClient } from 'viem';

import { MockSanctionsListAbi, MockSanctionsListBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/** The Chainalysis sanctions oracle on Ethereum mainnet; chains without it get a `MockSanctionsList`. */
export const CHAINALYSIS_SANCTIONS_LIST: Address = '0x40C57923924B5c5c5455c48D93317139ADDaC8fb';

export function deployMockSanctionsList(walletClient: WalletClient, publicClient: PublicClient): Promise<Address> {
  return deployContract(walletClient, publicClient, MockSanctionsListAbi, MockSanctionsListBytecode, []);
}
