import type { Address, PublicClient, WalletClient } from 'viem';

import { SIPAFactoryAbi, SIPAFactoryBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/** The factory bakes `accountRegistry` into the registration implementation it deploys, so the registry must exist
 *  first. */
export function deploySIPAFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, SIPAFactoryAbi, SIPAFactoryBytecode, [accountRegistry]);
}
