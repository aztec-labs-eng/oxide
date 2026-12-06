import { requireValue } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { fundL1Key } from '../lib/operations_funder.js';

// What the operations funder gives a fleet's registrar: its L1 key, which pays for TEE registrations on the
// TeeRegistry. A balance below `minimumWei` is topped up to `targetWei`. The registrar sends no L2 transactions.
export type RegistrarFunding = {
  l1: { minimumWei: bigint; targetWei: bigint };
};

const ether = (value: string): bigint => {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole!) * 10n ** 18n + BigInt(fraction.padEnd(18, '0'));
};

// Test chains: enough that a fleet never waits on a top-up.
const defaultFunding: RegistrarFunding = {
  l1: { minimumWei: ether('0.2'), targetWei: ether('0.5') },
};

// Chains whose fleets are funded with real assets, by L1 chain ID. A mainnet fork replay of two host registrations
// estimated 142.4 million gas: 0.0342 ETH at 0.20 gwei with 20% gas headroom. The target leaves a reserve for retries.
const fundingByChain: Record<number, RegistrarFunding> = {
  1: {
    l1: { minimumWei: ether('0.035'), targetWei: ether('0.05') },
  },
};

export function registrarFunding(chainId: number): RegistrarFunding {
  return fundingByChain[chainId] ?? defaultFunding;
}

// fund_registrar L1_KEY_SECRET_ID: tops up a fleet registrar's L1 key with its environment's chain's amounts.
export async function fundRegistrar(args: string[]): Promise<void> {
  const [l1Secret, ...extra] = args;
  requireValue(l1Secret && extra.length === 0, 'usage: fund_registrar L1_KEY_SECRET_ID');
  const { l1 } = registrarFunding(deployEnvironment().chain.chainId);
  await fundL1Key([l1Secret, String(l1.minimumWei), String(l1.targetWei)]);
}
