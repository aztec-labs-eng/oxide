import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistrationControllerAbi, RegistrationControllerBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export interface DeployRegistrationControllerArgs {
  accountRegistry: Address;
  pool: Address;
  /** The one accepted fee token (mainnet DAI; the test token elsewhere). */
  feeToken: Address;
  /** Minimum amount bridged to L2, on top of the registration fee. */
  registrationMin: bigint;
  /** Fee paid to `feeRecipient`. */
  registrationFee: bigint;
  /** Dedicated, unfunded subsidy manager — registration deposits draw no relayer subsidy. */
  subsidyManager: Address;
  depositFeeStore: Address;
  /** Receives the registration fee and the pool's deposit fee (the FPC funder). */
  feeRecipient: Address;
}

export async function deployRegistrationController(
  walletClient: WalletClient,
  publicClient: PublicClient,
  args: DeployRegistrationControllerArgs,
): Promise<Address> {
  return deployContract(walletClient, publicClient, RegistrationControllerAbi as any, RegistrationControllerBytecode, [
    args.accountRegistry,
    args.pool,
    args.feeToken,
    args.registrationMin,
    args.registrationFee,
    args.subsidyManager,
    args.depositFeeStore,
    args.feeRecipient,
  ]);
}
