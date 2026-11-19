import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistrationControllerAbi, RegistrationControllerBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/**
 * Deploys the RegistrationController (payment policy, name claim + record write). Bless it afterward with
 * `NameRegistry.updateRegistrationController` (owner gated). It reads the domain owner and the metadata registry from
 * the name registry. The name registry owner allows each registration SIPA factory with `setRegistrationFactory`.
 */
export function deployRegistrationController(
  walletClient: WalletClient,
  publicClient: PublicClient,
  nameRegistry: Address,
  feeToken: Address,
  registrationMin: bigint,
  registrationFee: bigint,
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationControllerAbi, RegistrationControllerBytecode, [
    nameRegistry,
    feeToken,
    registrationMin,
    registrationFee,
  ]);
}
