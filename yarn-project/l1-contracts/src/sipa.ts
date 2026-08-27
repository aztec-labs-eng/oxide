import { type Address, type Hex, type PublicClient, encodeFunctionData } from 'viem';

import { SIPAAbi } from './artifacts.js';

/** Inputs for `SIPA.sweep(token, relayer, intentData, proofs)`. */
export interface SweepArgs {
  token: Address;
  /** Address credited the depositRouter's tip. */
  relayer: Address;
  /** The abi-encoded intent record; MUST hash to the SIPA's committed `intentHash`. */
  intentData: Hex;
  /** Extra non-committed data the intent's `_execute` consumes; empty (`0x`) for a plain deposit. */
  proofs: Hex;
  /** Approved helper used to swap the SIPA-held token before executing the intent. */
  helper?: Address;
  /** Subsidy manager called after deposit, or the zero address for a fee-only sweep. */
  subsidyManager: Address;
}

/** `SIPA.sweep(...)` calldata: reveals the intent, runs its executor, and routes the swept balance into the depositRouter. */
export function encodeSweep(args: SweepArgs): Hex {
  if (args.helper) {
    return encodeFunctionData({
      abi: SIPAAbi,
      functionName: 'sweepWithHelper',
      args: [args.token, args.relayer, args.helper, args.subsidyManager, args.intentData, args.proofs],
    });
  }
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
