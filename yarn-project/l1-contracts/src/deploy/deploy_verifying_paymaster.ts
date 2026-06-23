import type { Address, PublicClient, WalletClient } from 'viem';

import { VerifyingPaymasterAbi, VerifyingPaymasterBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/// Deploys the test-only verifying paymaster bound to `entryPoint`, using `verifyingSigner`'s
/// secp256k1 signatures.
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
