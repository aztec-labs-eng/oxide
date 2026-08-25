import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistrationTermsAbi, RegistrationTermsBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export function deployRegistrationTerms(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  registrationSIPAImplementation: Address,
  feeToken: Address,
  registrationMin: bigint,
  registrationFee: bigint,
  beneficiary: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationTermsAbi, RegistrationTermsBytecode, [
    accountRegistry,
    registrationSIPAImplementation,
    feeToken,
    registrationMin,
    registrationFee,
    beneficiary,
  ]);
}
