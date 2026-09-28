import { startAnvil } from '@aztec/ethereum/test';

import { wrapAnvil } from '@oxide/e2e-coverage';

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
 * provides from the `osaka` hardfork. When e2e coverage is on, the chain records the L1 code that the suite runs.
 */
export async function startL1Chain(opts: { hardfork?: string } = {}): Promise<L1Chain> {
  const { anvil, rpcUrl } = await startAnvil({ port: 0, hardfork: opts.hardfork });
  // wrapAnvil replaces `anvil.stop`, so `stop` reads it when it is called.
  const stop = () => anvil.stop();
  const publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl), ccipRead: false });
  let chainId: bigint;
  try {
    chainId = BigInt(await publicClient.getChainId());
    await wrapAnvil(anvil, rpcUrl);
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
