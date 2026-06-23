import type { AztecNode } from '@aztec/aztec.js/node';
import { getPublicClient as createPublicClient } from '@aztec/ethereum/client';
import type { ViemPublicClient } from '@aztec/ethereum/types';

/** Block window for chunked L1 `eth_getLogs` scans (registry discovery). */
export const DEFAULT_L1_LOG_WINDOW = 10_000n;

/** Read-only L1 client for deposit watchers; chain id comes from the node and must match the RPC. */
export async function getL1PublicClient(
  l1RpcUrl: string,
  node: AztecNode,
): Promise<{ publicClient: ViemPublicClient; chainId: bigint }> {
  const info = await node.getNodeInfo();
  const expectedChainId = info.l1ChainId;
  const publicClient = createPublicClient({ l1RpcUrls: [l1RpcUrl], l1ChainId: expectedChainId });
  const rpcChainId = await publicClient.getChainId();
  if (rpcChainId !== expectedChainId) {
    throw new Error(
      `L1 RPC at ${l1RpcUrl} reports chain id ${rpcChainId}, but Aztec node reports l1ChainId ${expectedChainId}`,
    );
  }
  return { publicClient, chainId: BigInt(expectedChainId) };
}

const KNOWN_L1_NETWORKS: Record<string, string> = { '1': 'mainnet', '11155111': 'sepolia', '31337': 'anvil' };

/** Stable cursor key for an L1 stream. */
export function l1NetworkName(chainId: bigint): string {
  return KNOWN_L1_NETWORKS[chainId.toString()] ?? `chain-${chainId}`;
}

/** Stable cursor key for an L2 stream. */
export function l2NetworkName(rollupVersion: bigint): string {
  return `rollup-${rollupVersion}`;
}
