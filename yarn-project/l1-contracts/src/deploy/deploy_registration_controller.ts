import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistrationControllerAbi, RegistrationControllerBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/**
 * Deploys the RegistrationController payment-policy contract (fee token, floor, fee, beneficiary allowlist, signed terms) and
 * returns its address. Bind it to the registry afterward with `registry.setRegistrationController(terms)` (domain-owner
 * gated). The terms contract reads the domain owner from the registry, so it takes no owner arg; `initialBeneficiary`
 * is seeded as beneficiary id 0.
 */
export function deployRegistrationController(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  sipaFactory: Address,
  feeToken: Address,
  registrationMin: bigint,
  registrationFee: bigint,
  initialBeneficiary: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationControllerAbi, RegistrationControllerBytecode, [
    accountRegistry,
    sipaFactory,
    feeToken,
    registrationMin,
    registrationFee,
    initialBeneficiary,
  ]);
}
