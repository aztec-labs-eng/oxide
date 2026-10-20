import { type NodesByLabel, type ObserverNode, labelsByNode } from './aztec_node.js';
import { type CheckResult, settleLabels } from './checks.js';

export interface L2Fees {
  minFeePerMana: bigint;
  claimFpcFeeHeadroom?: number;
}

export type L2FeesByLabel = Map<string, L2Fees>;

export function readL2Fees(args: {
  nodes: NodesByLabel;
  claimFpcMaxFeePerL2Gas?: bigint;
}): Promise<CheckResult<L2FeesByLabel>> {
  return settleLabels(
    labelsByNode(args.nodes).map(({ node, labels }) => ({
      labels,
      run: () => readNodeFees(node, args.claimFpcMaxFeePerL2Gas),
    })),
  );
}

async function readNodeFees(node: ObserverNode, claimFpcMaxFeePerL2Gas: bigint | undefined): Promise<L2Fees> {
  const [current, predicted] = await Promise.all([node.getCurrentMinFees(), node.getPredictedMinFees()]);
  const minFeePerMana = [current, ...predicted].reduce(
    (worst, fees) => (fees.feePerL2Gas > worst ? fees.feePerL2Gas : worst),
    0n,
  );
  if (claimFpcMaxFeePerL2Gas === undefined || minFeePerMana === 0n) {
    return { minFeePerMana };
  }
  return { minFeePerMana, claimFpcFeeHeadroom: Number(claimFpcMaxFeePerL2Gas) / Number(minFeePerMana) };
}
