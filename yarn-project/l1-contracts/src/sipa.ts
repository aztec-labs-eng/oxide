import { type Address, type Hex, type PublicClient, encodeFunctionData } from 'viem';

import { SIPAAbi } from './artifacts.js';

export interface SweepArgs {
  token: Address;
  /** Address credited the pool's tip. */
  relayer: Address;
  subsidyManager: Address;
  intentData: Hex;
  proofs: Hex;
}

/** `SIPA.sweep(...)` calldata that drains the SIPA's token balance into the pool. */
export function encodeSweep(args: SweepArgs): Hex {
  return encodeFunctionData({
    abi: SIPAAbi,
    functionName: 'sweep',
    args: [args.token, args.relayer, args.subsidyManager, args.intentData, args.proofs],
  });
}

/** Read a deployed SIPA's `swept` flag: true once a non-resweepable SIPA has been swept. */
export async function readSipaSwept(publicClient: PublicClient, sipa: Address): Promise<boolean> {
  return await publicClient.readContract({ address: sipa, abi: SIPAAbi, functionName: 'swept' });
}

/** A SIPA `Sweep(index, amount)` event. `index` is the L1→L2 inbox leaf; `amount` is the L2-credited amount. */
export interface SweepEvent {
  index: bigint;
  amount: bigint;
  blockNumber: bigint;
}

/** Read a SIPA's `Sweep` events from `fromBlock` on. */
export async function getSipaSweeps(
  publicClient: PublicClient,
  sipa: Address,
  fromBlock: bigint | 'earliest' = 'earliest',
): Promise<SweepEvent[]> {
  const logs = await publicClient.getContractEvents({
    address: sipa,
    abi: SIPAAbi,
    eventName: 'Sweep',
    fromBlock,
    toBlock: 'latest',
  });
  return logs.map(log => ({ index: log.args.index!, amount: log.args.amount!, blockNumber: log.blockNumber! }));
}
