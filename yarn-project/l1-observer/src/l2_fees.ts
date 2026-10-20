import { type NodesByLabel, type ObserverNode, labelsByNode } from './aztec_node.js';
import { type CheckResult, settleLabels } from './checks.js';

export interface L2Fees {
  minFeePerMana: bigint;
  claimFpcFeeHeadroom?: number;
}

export type L2FeesByLabel = Map<string, L2Fees>;

export interface ClaimFpcFeeCap {
  maxFeePerGas: bigint;
  feePadding: number;
}

export function readL2Fees(args: {
  nodes: NodesByLabel;
  claimFpc?: ClaimFpcFeeCap;
}): Promise<CheckResult<L2FeesByLabel>> {
  return settleLabels(
    labelsByNode(args.nodes).map(({ node, labels }) => ({
      labels,
      run: () => readNodeFees(node, args.claimFpc),
    })),
  );
}

async function readNodeFees(node: ObserverNode, claimFpc: ClaimFpcFeeCap | undefined): Promise<L2Fees> {
  const [current, predicted] = await Promise.all([node.getCurrentMinFees(), node.getPredictedMinFees()]);
  const fees = [current, ...predicted];
  const minFeePerMana = highest(fees.map(fee => fee.feePerL2Gas));
  const feePerDaGas = highest(fees.map(fee => fee.feePerDaGas));
  const claimFpcFeeHeadroom = claimFpc && feeHeadroom(claimFpc, [minFeePerMana, feePerDaGas]);
  return claimFpcFeeHeadroom === undefined ? { minFeePerMana } : { minFeePerMana, claimFpcFeeHeadroom };
}

function highest(values: bigint[]): bigint {
  return values.reduce((worst, value) => (value > worst ? value : worst), 0n);
}

function feeHeadroom(claimFpc: ClaimFpcFeeCap, fees: bigint[]): number | undefined {
  const ratios = fees
    .filter(fee => fee > 0n)
    .map(fee => Number(claimFpc.maxFeePerGas) / (claimFpc.feePadding * Number(fee)));
  return ratios.length === 0 ? undefined : Math.min(...ratios);
}
