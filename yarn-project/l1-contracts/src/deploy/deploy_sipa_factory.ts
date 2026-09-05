import type { Address, PublicClient, WalletClient } from 'viem';

import { SIPAFactoryAbi, SIPAFactoryBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/** The permanent CREATE2 deployer, and the register of blessed intent implementations. `owner` curates that
 *  register: each rollup version's implementations are blessed once its Pool exists. */
export function deploySIPAFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  owner: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, SIPAFactoryAbi, SIPAFactoryBytecode, [owner]);
}
