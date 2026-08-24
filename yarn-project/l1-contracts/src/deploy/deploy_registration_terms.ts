import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistrationTermsAbi, RegistrationTermsBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/**
 * Deploys the RegistrationTerms payment-policy contract (fee token, floor, fee, beneficiary allowlist, fee waiver) and
 * returns its address. Bind it to the registry afterward with `registry.setRegistrationTerms(terms)` (domain-owner
 * gated). The terms contract reads the domain owner from the registry, so it takes no owner arg; `initialBeneficiary`
 * is seeded as beneficiary id 0.
 */
export async function deployRegistrationTerms(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  feeToken: Address,
  registrationMin: bigint,
  registrationFee: bigint,
  initialBeneficiary: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationTermsAbi, RegistrationTermsBytecode, [
    accountRegistry,
    feeToken,
    registrationMin,
    registrationFee,
    initialBeneficiary,
  ]);
}
