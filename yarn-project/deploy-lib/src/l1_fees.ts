import { type Chain, parseGwei } from 'viem';

/**
 * Priority-fee floor for every L1 transaction the deploy sends through viem or forge. Mainnet RPCs can answer
 * `eth_maxPriorityFeePerGas` with 0 when the network is quiet, and a zero-tip transaction was observed to stay
 * pending, so the deploy stalled at its first receipt wait. `OXIDE_L1_PRIORITY_FEE_GWEI` overrides the default.
 */
const DEFAULT_PRIORITY_FEE_GWEI = '0.01';

export function l1PriorityFeeGweiOverride(): string | undefined {
  const raw = process.env.OXIDE_L1_PRIORITY_FEE_GWEI?.trim();
  if (raw === undefined || raw === '') {
    return undefined;
  }
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw new Error(`OXIDE_L1_PRIORITY_FEE_GWEI must be a decimal gwei amount, got ${JSON.stringify(raw)}`);
  }
  if (parseGwei(raw) === 0n) {
    throw new Error('OXIDE_L1_PRIORITY_FEE_GWEI must be greater than zero');
  }
  return raw;
}

export function l1PriorityFeeWei(): bigint {
  return parseGwei(l1PriorityFeeGweiOverride() ?? DEFAULT_PRIORITY_FEE_GWEI);
}

/** The chain with `fees.defaultPriorityFee` pinned to the floor, so viem stops asking the RPC for a tip. */
export function withL1PriorityFee<C extends Chain>(chain: C): C {
  return { ...chain, fees: { ...chain.fees, defaultPriorityFee: l1PriorityFeeWei() } };
}
