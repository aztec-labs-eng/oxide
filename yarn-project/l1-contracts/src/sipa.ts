import { type Address, type Hex, type PublicClient, encodeFunctionData } from 'viem';

import { DepositSIPAAbi, DepositSubsidyAbi, SIPAAbi } from './artifacts.js';
import type { SipaIntent } from './sipa_factory.js';

/** Inputs for `SIPA.sweep(token, relayer, intentData, proofs)`. */
export interface SweepArgs {
  token: Address;
  /** Address credited the pool's tip. */
  relayer: Address;
  /** The abi-encoded intent record; MUST hash to the SIPA's committed `intentHash`. */
  intentData: Hex;
  /** Extra non-committed data the intent's `_execute` consumes; empty (`0x`) for a plain deposit. */
  proofs: Hex;
}

/** `SIPA.sweep(...)` calldata: reveals the intent, runs its executor, and routes the swept balance into the pool. */
export function encodeSweep(args: SweepArgs): Hex {
  return encodeFunctionData({
    abi: SIPAAbi,
    functionName: 'sweep',
    args: [args.token, args.relayer, args.intentData, args.proofs],
  });
}

/**
 * `DepositSubsidy.sweepForSubsidy(sipa, ...)` calldata: the same sweep, driven by the deposit subsidy so it is
 * clocked and paid for the gas it burns. A bare `encodeSweep` still bridges the deposit; it just earns nothing on
 * top of the fee.
 */
export function encodeSweepForSubsidy(sipa: Address, args: SweepArgs): Hex {
  return encodeFunctionData({
    abi: DepositSubsidyAbi,
    functionName: 'sweepForSubsidy',
    args: [sipa, args.token, args.relayer, args.intentData, args.proofs],
  });
}

/** The SIPA that `deployAndSweepForSubsidy` deploys. The deposit subsidy gets the implementation from the factory
 *  (`tableImplementationFor` or `implementationFor`) and gets the intent hash from the sweep's `intentData`. */
export interface SubsidizedDeployArgs {
  intent: SipaIntent;
  /** Forwarding table the clone commits to. `address(0)` for a portal-bound (registration) SIPA. */
  table: Address;
  recoveryCommitment: Hex;
  resweepable: boolean;
}

/** `DepositSubsidy.deployAndSweepForSubsidy(...)` calldata: deploys the SIPA if it has no code, then sweeps it. */
export function encodeDeployAndSweepForSubsidy(deploy: SubsidizedDeployArgs, args: SweepArgs): Hex {
  return encodeFunctionData({
    abi: DepositSubsidyAbi,
    functionName: 'deployAndSweepForSubsidy',
    args: [
      deploy.intent,
      deploy.table,
      deploy.recoveryCommitment,
      deploy.resweepable,
      args.token,
      args.relayer,
      args.intentData,
      args.proofs,
    ],
  });
}

/** The forwarding table a table-based SIPA clone commits to. */
export async function readSipaForwardingTable(publicClient: PublicClient, sipa: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: sipa,
    abi: DepositSIPAAbi,
    functionName: 'forwardingTable',
  })) as Address;
}

/** A SIPA `Sweep` event. Table-based SIPAs emit `(token, portal, index, amount)`. Portal-bound SIPAs emit
 *  `(index, amount)` only. */
export interface SweepEvent {
  token?: Address;
  portal?: Address;
  index: bigint;
  amount: bigint;
  blockNumber: bigint;
}

/** Read a SIPA's `Sweep` events from `fromBlock` on. Decodes both the table-based and the portal-bound signatures. */
export async function getSipaSweeps(
  publicClient: PublicClient,
  sipa: Address,
  fromBlock: bigint | 'earliest' = 'earliest',
): Promise<SweepEvent[]> {
  const [tableLogs, portalLogs] = await Promise.all([
    publicClient.getContractEvents({
      address: sipa,
      abi: DepositSIPAAbi,
      eventName: 'Sweep',
      fromBlock,
      toBlock: 'latest',
    }),
    publicClient.getContractEvents({
      address: sipa,
      abi: SIPAAbi,
      eventName: 'Sweep',
      fromBlock,
      toBlock: 'latest',
    }),
  ]);
  const tableSweeps = tableLogs.map(log => ({
    token: log.args.token,
    portal: log.args.portal,
    index: log.args.index!,
    amount: log.args.amount!,
    blockNumber: log.blockNumber!,
  }));
  if (tableSweeps.length > 0) {
    return tableSweeps;
  }
  return portalLogs.map(log => ({
    index: log.args.index!,
    amount: log.args.amount!,
    blockNumber: log.blockNumber!,
  }));
}
