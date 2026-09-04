import type { Address, PublicClient, WalletClient } from 'viem';

import { SIPAFactoryAbi, SIPAFactoryBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/** The factory builds both SIPA implementations, and each pins `nameRegistry` — that is where a SIPA reads the
 *  deposit pool and the fee store, so the registry must exist first. */
export function deploySIPAFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  nameRegistry: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, SIPAFactoryAbi, SIPAFactoryBytecode, [nameRegistry]);
}
