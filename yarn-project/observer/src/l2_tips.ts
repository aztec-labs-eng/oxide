import type { NodesByLabel, ObserverNode } from './aztec_node.js';
import { type CheckResult, type LabelFailure, labelFailure } from './checks.js';

export interface L2TipAges {
  provenBlock: number;
  provenAgeSeconds: number;
  provenOverdueSeconds: number;
  finalizedAgeSeconds: number;
}

export type L2TipAgesByLabel = Map<string, L2TipAges>;

type TipTag = 'proven' | 'finalized';

export async function readL2Tips(nodes: NodesByLabel, nowSeconds: number): Promise<CheckResult<L2TipAgesByLabel>> {
  const labelsByNode = new Map<ObserverNode, string[]>();
  for (const [label, node] of nodes) {
    labelsByNode.set(node, [...(labelsByNode.get(node) ?? []), label]);
  }
  const distinct = [...labelsByNode];
  const settled = await Promise.allSettled(distinct.map(([node]) => readNodeTips(node, nowSeconds)));
  const value: L2TipAgesByLabel = new Map();
  const failures: LabelFailure[] = [];
  settled.forEach((result, index) => {
    for (const label of distinct[index][1]) {
      if (result.status === 'fulfilled') {
        value.set(label, result.value);
      } else {
        failures.push(labelFailure(label, result.reason));
      }
    }
  });
  return { value, failures };
}

async function readNodeTips(node: ObserverNode, nowSeconds: number): Promise<L2TipAges> {
  const [constants, proven, finalized] = await Promise.all([
    node.getL1Constants(),
    readTip(node, 'proven'),
    readTip(node, 'finalized'),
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

async function readTip(node: ObserverNode, tag: TipTag): Promise<{ blockNumber: number; timestamp: bigint }> {
  const block = await node.getBlockData(tag);
  if (block === undefined) {
    throw new Error(`the node has no ${tag} L2 block`);
  }
  const { blockNumber, timestamp } = block.header.globalVariables;
  return { blockNumber, timestamp };
}

function age(nowSeconds: number, timestamp: bigint): number {
  return Math.max(nowSeconds - Number(timestamp), 0);
}
