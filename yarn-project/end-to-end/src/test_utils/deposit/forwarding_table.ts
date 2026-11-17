import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';

import { type ForwardingTableFactoryFees, deployForwardingTable } from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

/**
 * Deploys a forwarding table for `rollupVersion` that routes each token to its portal, with the fees of each SIPA
 * factory of `fees` for every row. `defaultForwardingTableFees` gives each factory its default sweep tip and no
 * beneficiary fee. The deployer owns the table and is its beneficiary.
 */
export function deployTestForwardingTable(
  l1Client: ExtendedViemWalletClient,
  publicClient: PublicClient,
  args: {
    rollupVersion: bigint;
    rows: { token: Address; portal: Address }[];
    fees: ForwardingTableFactoryFees[];
  },
): Promise<Address> {
  return deployForwardingTable(l1Client, publicClient, {
    owner: l1Client.account.address,
    rollupVersion: args.rollupVersion,
    beneficiary: l1Client.account.address,
    rows: args.rows.map(row => ({ ...row, factories: args.fees })),
  });
}
