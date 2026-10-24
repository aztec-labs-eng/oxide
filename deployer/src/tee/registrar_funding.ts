import { requireValue } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { fundL1Key, fundL2Account } from '../lib/operations_funder.js';

// What the operations funder gives a fleet's registrar: its L1 key, which pays for TEE registrations on the Portal,
// and its L2 account, which pays its fee juice. A balance below `minimum` is topped up.
export type RegistrarFunding = {
  l1: { minimumWei: bigint; targetWei: bigint };
  l2: { minimum: bigint; amount: bigint };
};

const ether = (value: string): bigint => {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole!) * 10n ** 18n + BigInt(fraction.padEnd(18, '0'));
};

// Test chains: enough that a fleet never waits on a top-up.
const defaultFunding: RegistrarFunding = {
  l1: { minimumWei: ether('0.2'), targetWei: ether('0.5') },
  l2: { minimum: ether('10'), amount: ether('100') },
};

// Chains whose fleets are funded with real assets, by L1 chain ID. sky-staging's flt-sky-v2 registrar, funded by hand,
// spent 0.0176 ETH on its first registration, which also verified the certificate chain, and 4.2 fee juice. Only a
// provision tops the key up, so the target pays for about five registrations. The minimum is also the low-balance
// alarm threshold. It leaves enough for a full rollout of a two-host fleet.
const fundingByChain: Record<number, RegistrarFunding> = {
  1: {
    l1: { minimumWei: ether('0.05'), targetWei: ether('0.1') },
    l2: { minimum: ether('5'), amount: ether('10') },
  },
};

export function registrarFunding(chainId: number): RegistrarFunding {
  return fundingByChain[chainId] ?? defaultFunding;
}

// fund_registrar L1_KEY_SECRET_ID OPERATOR_SECRET_ID: tops up a fleet registrar's L1 key and L2 account with its
// environment's chain's amounts.
export async function fundRegistrar(args: string[]): Promise<void> {
  const [l1Secret, operatorSecret, ...extra] = args;
  requireValue(l1Secret && operatorSecret && extra.length === 0,
    'usage: fund_registrar L1_KEY_SECRET_ID OPERATOR_SECRET_ID');
  const { l1, l2 } = registrarFunding(deployEnvironment().chain.chainId);
  await fundL1Key([l1Secret, String(l1.minimumWei), String(l1.targetWei)]);
  await fundL2Account([operatorSecret, 'initializerless', String(l2.minimum), String(l2.amount)]);
}
