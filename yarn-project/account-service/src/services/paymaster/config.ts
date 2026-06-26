import type { Address, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { optionalEnv, requireAddress, requireEnv, requireHex32, requireNumber } from '../../env.js';

/** Config for the paymaster service (not to be confused with the L1 paymaster contract that the service operates) */
export type PaymasterConfig = {
  chainId: number;
  l1RpcUrl: string;
  /** Verifying paymaster that trusts the `signer` key. */
  paymaster: Address;
  /** Signs paymaster sponsorships. */
  signer: LocalAccount;
  /** Seconds a sponsorship stays valid; its `validUntil` is now + this. */
  validityWindowSeconds: number;
  /** Gas the EntryPoint allots to the paymaster's validate/postOp hooks */
  verificationGasLimit: bigint;
  postOpGasLimit: bigint;
};

export function loadPaymasterConfig(): PaymasterConfig {
  return {
    chainId: requireNumber('OXIDE_ACCOUNT_CHAIN_ID'),
    l1RpcUrl: requireEnv('OXIDE_ACCOUNT_L1_RPC_URL'),
    paymaster: requireAddress('OXIDE_ACCOUNT_PAYMASTER'),
    signer: privateKeyToAccount(requireHex32('OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY')),
    validityWindowSeconds: parseInt(optionalEnv('OXIDE_ACCOUNT_PAYMASTER_VALIDITY_WINDOW_SECONDS') ?? '3600', 10),
    verificationGasLimit: BigInt(optionalEnv('OXIDE_ACCOUNT_PAYMASTER_VERIFICATION_GAS_LIMIT') ?? '100000'),
    postOpGasLimit: BigInt(optionalEnv('OXIDE_ACCOUNT_PAYMASTER_POSTOP_GAS_LIMIT') ?? '50000'),
  };
}
