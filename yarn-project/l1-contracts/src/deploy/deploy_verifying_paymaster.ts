import type { Address, PublicClient, WalletClient } from 'viem';

import { VerifyingPaymasterAbi, VerifyingPaymasterBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/// Deploys the verifying paymaster bound to `entryPoint`, sponsoring ops signed by `verifyingSigner`
/// (secp256k1).
export function deployVerifyingPaymaster(
  walletClient: WalletClient,
  publicClient: PublicClient,
  entryPoint: Address,
  verifyingSigner: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, VerifyingPaymasterAbi, VerifyingPaymasterBytecode, [
    entryPoint,
    verifyingSigner,
  ]);
}
