import { type Chain, type Client, parseGwei } from 'viem';
import { estimateMaxPriorityFeePerGas } from 'viem/actions';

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

export async function l1PriorityFeeWei(client: Client): Promise<bigint> {
  const floor = parseGwei(l1PriorityFeeGweiOverride() ?? DEFAULT_PRIORITY_FEE_GWEI);
  const chain = client.chain ? { ...client.chain, fees: undefined } : null;
  const estimate = await estimateMaxPriorityFeePerGas(client, { chain }).catch(() => floor);
  return estimate > floor ? estimate : floor;
}

/** The chain with `fees.maxPriorityFeePerGas` clamped to the floor, so the tip viem estimates does not fall below it. */
export function withL1PriorityFee<C extends Chain>(chain: C): C {
  return { ...chain, fees: { ...chain.fees, maxPriorityFeePerGas: ({ client }) => l1PriorityFeeWei(client) } };
}
