import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistrationControllerAbi, RegistrationControllerBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/**
 * Deploys the stub RegistrationController (accepts every caller, charges nothing) and returns its address. Bind it to
 * the registry afterward with `registry.setRegistrationController(controller)` (domain-owner gated).
 */
export function deployRegistrationController(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationControllerAbi, RegistrationControllerBytecode, [
    accountRegistry,
  ]);
}
