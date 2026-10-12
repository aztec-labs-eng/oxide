import { startAnvil } from '@aztec-labs/ethereum/test';

import { type PublicClient, type WalletClient, createPublicClient, createWalletClient, http } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

/** A local anvil chain with no rollup, for the suites that test L1 contracts only. */
export interface L1Chain {
  rpcUrl: string;
  publicClient: PublicClient;
  chainId: bigint;
  /** A wallet client that sends from `account`. */
  walletFor(account: PrivateKeyAccount): WalletClient;
  stop(): Promise<void>;
}

/**
 * Starts anvil on a free port. WebAuthn assertions verify P256 signatures through the EIP-7951 precompile, which anvil
 * provides from the `osaka` hardfork.
 */
export async function startL1Chain(opts: { hardfork?: string } = {}): Promise<L1Chain> {
  const { rpcUrl, stop } = await startAnvil({ port: 0, hardfork: opts.hardfork });
  const publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl), ccipRead: false });
  let chainId: bigint;
  try {
    chainId = BigInt(await publicClient.getChainId());
  } catch (err) {
    await stop();
    throw err;
  }
  return {
    rpcUrl,
    publicClient,
    chainId,
    walletFor: account => createWalletClient({ account, chain: foundry, transport: http(rpcUrl) }),
    stop,
  };
}
