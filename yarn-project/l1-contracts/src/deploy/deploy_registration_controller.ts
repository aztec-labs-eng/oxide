import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistrationControllerAbi, RegistrationControllerBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/**
 * Deploys the RegistrationController contract (payment policy — fee token, floor, fee, beneficiary allowlist, signed
 * terms — plus owner consent verification and the 4337 account deploy through `accountFactory`) and returns its
 * address. Bind it to the registry afterward with `registry.updateRegistrationController(terms)`, which the registry's
 * `Ownable` owner signs.
 * The terms contract reads the domain owner from the registry, so it takes no owner arg; `initialBeneficiary` is
 * seeded as beneficiary id 0.
 */
export function deployRegistrationController(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
  sipaFactory: Address,
  accountFactory: Address,
  feeToken: Address,
  registrationMin: bigint,
  registrationFee: bigint,
  initialBeneficiary: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationControllerAbi, RegistrationControllerBytecode, [
    accountRegistry,
    sipaFactory,
    accountFactory,
    feeToken,
    registrationMin,
    registrationFee,
    initialBeneficiary,
  ]);
}
