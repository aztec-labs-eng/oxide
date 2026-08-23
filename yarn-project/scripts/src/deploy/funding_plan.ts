import type { Address } from 'viem';

/** One asset an environment account must hold before its consumer runs. */
export interface FundingRequirement {
  role: string;
  address: Address;
  asset:
    | { kind: 'native'; symbol: 'ETH'; decimals: 18 }
    | { kind: 'erc20'; address: Address; symbol: string; decimals: number };
  /** Refill only below this balance. Inventory requirements set this equal to target. */
  minimum: bigint;
  /** Balance to converge to once minimum is crossed. */
  target: bigint;
  current: bigint;
  reason: string;
}

export interface FundingPlanLine extends FundingRequirement {
  shortfall: bigint;
}

export interface FundingPlan {
  lines: FundingPlanLine[];
  transfers: FundingPlanLine[];
  /** Amount sent to recipients, excluding the funder's transaction gas. */
  nativeTransferTotal: bigint;
  erc20TransferTotals: Map<Address, bigint>;
}

/** The two L1 inventories from which the deployment's L1-to-L2 bridges and testnet pool consume. */
export function feeAssetInventory(input: {
  operatorBridge: bigint;
  resolverBridge: bigint;
  broadcasterBridge: bigint;
  pool: bigint;
}): { protocolDeployer: bigint; resolverDeployer: bigint } {
  for (const [name, value] of Object.entries(input)) {
    if (value < 0n) {
      throw new Error(`${name} fee-asset requirement cannot be negative.`);
    }
  }
  return {
    protocolDeployer: input.operatorBridge + input.resolverBridge + input.pool,
    resolverDeployer: input.broadcasterBridge,
  };
}

/**
 * Apply refill hysteresis to a resolved set of balances. Kept pure because this decides how much real money moves.
 */
export function planFunding(requirements: readonly FundingRequirement[]): FundingPlan {
  const seen = new Set<string>();
  const lines = requirements.map(requirement => {
    if (requirement.minimum < 0n || requirement.target < requirement.minimum || requirement.current < 0n) {
      throw new Error(
        `${requirement.role}: require 0 <= minimum <= target and current >= 0 ` +
          `(got current=${requirement.current}, minimum=${requirement.minimum}, target=${requirement.target}).`,
      );
    }
    const assetKey = requirement.asset.kind === 'native' ? 'native' : requirement.asset.address.toLowerCase();
    const key = `${requirement.address.toLowerCase()}:${assetKey}`;
    if (seen.has(key)) {
      throw new Error(`duplicate funding requirement for ${requirement.address} / ${assetKey}; aggregate it first.`);
    }
    seen.add(key);
    const shortfall = requirement.current < requirement.minimum ? requirement.target - requirement.current : 0n;
    return { ...requirement, shortfall };
  });

  const transfers = lines.filter(line => line.shortfall > 0n);
  const nativeTransferTotal = transfers
    .filter(line => line.asset.kind === 'native')
    .reduce((total, line) => total + line.shortfall, 0n);
  const erc20TransferTotals = new Map<Address, bigint>();
  for (const line of transfers) {
    if (line.asset.kind === 'erc20') {
      erc20TransferTotals.set(line.asset.address, (erc20TransferTotals.get(line.asset.address) ?? 0n) + line.shortfall);
    }
  }
  return { lines, transfers, nativeTransferTotal, erc20TransferTotals };
}
