import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistrationSIPAAbi, RegistrationSIPABytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export function deployRegistrationSIPA(walletClient: WalletClient, publicClient: PublicClient): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationSIPAAbi, RegistrationSIPABytecode);
}
