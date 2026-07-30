import { type Address, type Hex, type PublicClient, encodeFunctionData } from 'viem';

import { SIPAAbi } from './artifacts.js';

/**
 * Proof that a specific ERC-20 `Transfer` funded the SIPA on the canonical chain: an RLP block header whose hash the
 * EVM can still look up, a Merkle-Patricia inclusion proof of one receipt under that header's receiptsRoot, and the
 * position of the `Transfer` log inside that receipt. Mirrors `FundingProofLib.FundingProof`.
 */
export interface FundingProofArg {
  blockNumber: bigint;
  header: Hex;
  txIndex: bigint;
  receiptProof: Hex[];
  logIndex: bigint;
}

/** Inputs for `SIPA.sweep(token, relayer, subsidyManager, fundingProof)`. */
export interface SweepArgs {
  token: Address;
  /** Address credited the pool's tip. */
  relayer: Address;
  subsidyManager: Address;
  /** Attributes the swept amount to a funder so the sweep can screen them against the SIPA's sanctions list. */
  fundingProof: FundingProofArg;
}

/** `SIPA.sweep(...)` calldata that relays the proven funding amount into the pool. */
export function encodeSweep(args: SweepArgs): Hex {
  return encodeFunctionData({
    abi: SIPAAbi,
    functionName: 'sweep',
    args: [args.token, args.relayer, args.subsidyManager, args.fundingProof],
  });
}

/** Read a deployed SIPA's `swept` flag: true once a non-resweepable SIPA has been swept. */
export async function readSipaSwept(publicClient: PublicClient, sipa: Address): Promise<boolean> {
  return await publicClient.readContract({ address: sipa, abi: SIPAAbi, functionName: 'swept' });
}

/** A SIPA `Sweep(index, amount)` event. `index` is the L1→L2 inbox leaf. */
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
