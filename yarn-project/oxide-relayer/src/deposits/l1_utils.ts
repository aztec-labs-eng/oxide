import type { AztecNode } from '@aztec/aztec.js/node';
import { getPublicClient as createPublicClient } from '@aztec/ethereum/client';
import type { ViemPublicClient } from '@aztec/ethereum/types';

/** Read-only L1 client; L1 chain id from the aztec node must match `readL1RpcUrl` chain id. */
export async function getL1PublicClient(
  readL1RpcUrl: string,
  node: AztecNode,
): Promise<{
  publicClient: ViemPublicClient;
  chainId: bigint;
  nodeInfo: Awaited<ReturnType<AztecNode['getNodeInfo']>>;
}> {
  const info = await node.getNodeInfo();
  const expectedChainId = info.l1ChainId;
  const publicClient = createPublicClient({ l1RpcUrls: [readL1RpcUrl], l1ChainId: expectedChainId });
  const rpcChainId = await publicClient.getChainId();
  if (rpcChainId !== expectedChainId) {
    throw new Error(
      `L1 RPC at ${readL1RpcUrl} reports chain id ${rpcChainId}, but Aztec node reports l1ChainId ${expectedChainId}`,
    );
  }
  return { publicClient, chainId: BigInt(expectedChainId), nodeInfo: info };
}

const KNOWN_L1_NETWORKS: Record<string, string> = { '1': 'mainnet', '11155111': 'sepolia', '31337': 'anvil' };

export function l1ChainIdToName(chainId: bigint): string {
  return KNOWN_L1_NETWORKS[chainId.toString()] ?? `chain-${chainId}`;
}

export function l2NetworkName(rollupVersion: bigint): string {
  return `rollup-${rollupVersion}`;
}
