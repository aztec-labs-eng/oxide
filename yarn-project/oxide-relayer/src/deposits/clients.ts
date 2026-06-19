import { type AztecNode, createAztecNodeClient } from '@aztec/aztec.js/node';
import { getPublicClient } from '@aztec/ethereum/client';
import type { ViemPublicClient } from '@aztec/ethereum/types';

export interface DepositL1 {
  publicClient: ViemPublicClient;
  chainId: bigint;
}

export function createNodeClient(aztecNodeUrl: string): AztecNode {
  return createAztecNodeClient(aztecNodeUrl);
}

/** Build a read-only L1 client, taking the L1 chain id from the node so the two agree. */
export async function buildDepositL1(l1RpcUrl: string, node: AztecNode): Promise<DepositL1> {
  const info = await node.getNodeInfo();
  const publicClient = getPublicClient({ l1RpcUrls: [l1RpcUrl], l1ChainId: info.l1ChainId });
  return { publicClient, chainId: BigInt(info.l1ChainId) };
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
