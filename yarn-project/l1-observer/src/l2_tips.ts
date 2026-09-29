import { type NodesByLabel, type ObserverNode, readBlock } from './aztec_node.js';
import { type CheckResult, settleLabels } from './checks.js';

export interface L2TipAges {
  provenBlock: number;
  provenAgeSeconds: number;
  provenOverdueSeconds: number;
  finalizedAgeSeconds: number;
}

export type L2TipAgesByLabel = Map<string, L2TipAges>;

export function readL2Tips(nodes: NodesByLabel, nowSeconds: number): Promise<CheckResult<L2TipAgesByLabel>> {
  const labelsByNode = new Map<ObserverNode, string[]>();
  for (const [label, node] of nodes) {
    labelsByNode.set(node, [...(labelsByNode.get(node) ?? []), label]);
  }
  return settleLabels(
    [...labelsByNode].map(([node, labels]) => ({ labels, run: () => readNodeTips(node, nowSeconds) })),
  );
}

async function readNodeTips(node: ObserverNode, nowSeconds: number): Promise<L2TipAges> {
  const [constants, proven, finalized] = await Promise.all([
    node.getL1Constants(),
    readBlock(node, 'proven'),
    readBlock(node, 'finalized'),
  ]);
  const windowSeconds = (1 + constants.proofSubmissionEpochs) * constants.epochDuration * constants.slotDuration;
  const provenAgeSeconds = age(nowSeconds, proven.timestamp);
  return {
    provenBlock: proven.blockNumber,
    provenAgeSeconds,
    provenOverdueSeconds: Math.max(provenAgeSeconds - windowSeconds, 0),
    finalizedAgeSeconds: age(nowSeconds, finalized.timestamp),
  };
}

function age(nowSeconds: number, timestamp: bigint): number {
  return Math.max(nowSeconds - Number(timestamp), 0);
}
