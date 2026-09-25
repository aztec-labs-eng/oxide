import {
  type Chain,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
} from 'viem';

function makeChain(chainId: number, l1RpcUrl: string): Chain {
  return defineChain({
    id: chainId,
    name: `chain-${chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [l1RpcUrl] } },
  });
}

export function makePublicClient(chainId: number, l1RpcUrl: string): PublicClient {
  return createPublicClient({ chain: makeChain(chainId, l1RpcUrl), transport: http(l1RpcUrl) });
}

export function makeWalletClient(chainId: number, l1RpcUrl: string, signer: LocalAccount): WalletClient {
  return createWalletClient({ account: signer, chain: makeChain(chainId, l1RpcUrl), transport: http(l1RpcUrl) });
}
