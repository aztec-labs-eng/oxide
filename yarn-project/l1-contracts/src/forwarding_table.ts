import type { Address, PublicClient } from 'viem';

import { ForwardingTableAbi } from './artifacts.js';

/** One listed token on a forwarding table. */
export interface ForwardingTableRow {
  token: Address;
  portal: Address;
  tip: bigint;
  depositFee: bigint;
}

/** Replay `RowSet` and `RowRemoved` from `fromBlock` on and return the current listed rows. */
export async function getForwardingTableRows(
  publicClient: PublicClient,
  table: Address,
  fromBlock: bigint | 'earliest' = 'earliest',
): Promise<ForwardingTableRow[]> {
  const [setLogs, removedLogs] = await Promise.all([
    publicClient.getContractEvents({
      address: table,
      abi: ForwardingTableAbi,
      eventName: 'RowSet',
      fromBlock,
      toBlock: 'latest',
    }),
    publicClient.getContractEvents({
      address: table,
      abi: ForwardingTableAbi,
      eventName: 'RowRemoved',
      fromBlock,
      toBlock: 'latest',
    }),
  ]);
  const events = [
    ...setLogs.map(log => ({
      blockNumber: log.blockNumber ?? 0n,
      logIndex: log.logIndex ?? 0,
      kind: 'set' as const,
      token: log.args.token!,
      portal: log.args.portal!,
      tip: log.args.tip!,
      depositFee: log.args.depositFee!,
    })),
    ...removedLogs.map(log => ({
      blockNumber: log.blockNumber ?? 0n,
      logIndex: log.logIndex ?? 0,
      kind: 'removed' as const,
      token: log.args.token!,
    })),
  ].sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) {
      return a.blockNumber < b.blockNumber ? -1 : 1;
    }
    return a.logIndex - b.logIndex;
  });
  const rows = new Map<Address, ForwardingTableRow>();
  for (const event of events) {
    if (event.kind === 'removed') {
      rows.delete(event.token);
    } else {
      rows.set(event.token, {
        token: event.token,
        portal: event.portal,
        tip: event.tip,
        depositFee: event.depositFee,
      });
    }
  }
  return [...rows.values()];
}

/** The tokens the table currently lists, in the order `getForwardingTableRows` returns them. */
export async function getForwardingTableTokens(
  publicClient: PublicClient,
  table: Address,
  fromBlock: bigint | 'earliest' = 'earliest',
): Promise<Address[]> {
  return (await getForwardingTableRows(publicClient, table, fromBlock)).map(row => row.token);
}

/** The live row for `token`, including the table beneficiary. Reverts on chain when the token is not listed. */
export async function readForwardingTableRow(
  publicClient: PublicClient,
  table: Address,
  token: Address,
): Promise<{ portal: Address; tip: bigint; depositFee: bigint; beneficiary: Address }> {
  const [portal, tip, depositFee, beneficiary] = (await publicClient.readContract({
    address: table,
    abi: ForwardingTableAbi,
    functionName: 'rowFor',
    args: [token],
  })) as readonly [Address, bigint, bigint, Address];
  return { portal, tip, depositFee, beneficiary };
}

export async function readForwardingTableBeneficiary(publicClient: PublicClient, table: Address): Promise<Address> {
  return (await publicClient.readContract({
    address: table,
    abi: ForwardingTableAbi,
    functionName: '$beneficiary',
  })) as Address;
}
