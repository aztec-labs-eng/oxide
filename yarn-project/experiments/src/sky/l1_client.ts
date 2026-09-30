import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client, getPublicClient } from '@aztec/ethereum/client';
import type { ExtendedViemWalletClient, ViemPublicClient } from '@aztec/ethereum/types';

import { type Hex, createPublicClient, http } from 'viem';

export interface L1Client {
  client: ExtendedViemWalletClient;
  chainId: bigint;
}

export interface L1ReadClient {
  client: ViemPublicClient;
  chainId: bigint;
}

export async function createL1ReadClient(rpcUrl: string): Promise<L1ReadClient> {
  const chainId = await createPublicClient({ transport: http(rpcUrl) }).getChainId();
  return { client: getPublicClient({ l1RpcUrls: [rpcUrl], l1ChainId: chainId }), chainId: BigInt(chainId) };
}

export async function createL1Client(rpcUrl: string, privateKey: Hex): Promise<L1Client> {
  const chainId = await createPublicClient({ transport: http(rpcUrl) }).getChainId();
  const chain = createEthereumChain([rpcUrl], chainId).chainInfo;
  return { client: createExtendedL1Client([rpcUrl], privateKey, chain), chainId: BigInt(chainId) };
}
