import { type Address, type LocalAccount, nonceManager } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { requireAddress, requireEnv, requireHex32, requireNumber } from '../../env.js';

export type BundlerConfig = {
  chainId: number;
  l1RpcUrl: string;
  /** CREATE2 factory that deploys accounts from a bootstrap key. */
  factory: Address;
  /** EOA that broadcasts the bootstrap and bundle txs, and receives the gas refund. */
  account: LocalAccount;
};

export function loadBundlerConfig(): BundlerConfig {
  return {
    chainId: requireNumber('OXIDE_ACCOUNT_CHAIN_ID'),
    l1RpcUrl: requireEnv('OXIDE_ACCOUNT_L1_RPC_URL'),
    factory: requireAddress('OXIDE_ACCOUNT_FACTORY'),
    account: privateKeyToAccount(requireHex32('OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY'), { nonceManager }),
  };
}
