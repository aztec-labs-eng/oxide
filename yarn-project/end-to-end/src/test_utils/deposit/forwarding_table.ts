import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';

import {
  DEFAULT_FORWARDING_TABLE_INTENTS,
  type ForwardingTableIntentFees,
  deployForwardingTable,
} from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

/**
 * Deploys a forwarding table for `rollupVersion` that routes each token to its portal, with the fees of `intents` for
 * every row. Without `intents`, every intent has its default sweep tip and no beneficiary fee. The deployer owns the
 * table and is its beneficiary.
 */
export function deployTestForwardingTable(
  l1Client: ExtendedViemWalletClient,
  publicClient: PublicClient,
  args: {
    rollupVersion: bigint;
    rows: { token: Address; portal: Address }[];
    intents?: ForwardingTableIntentFees[];
  },
): Promise<Address> {
  const intents = args.intents ?? DEFAULT_FORWARDING_TABLE_INTENTS;
  return deployForwardingTable(l1Client, publicClient, {
    owner: l1Client.account.address,
    rollupVersion: args.rollupVersion,
    beneficiary: l1Client.account.address,
    rows: args.rows.map(row => ({ ...row, intents })),
  });
}
