import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';

import { DEFAULT_FORWARDING_TABLE_INTENTS, deployForwardingTable } from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

/**
 * Deploys a forwarding table for `rollupVersion` that routes each token to its portal, with the default sweep tips for
 * every intent. The deployer owns the table and is its beneficiary.
 */
export function deployTestForwardingTable(
  l1Client: ExtendedViemWalletClient,
  publicClient: PublicClient,
  args: { rollupVersion: bigint; rows: { token: Address; portal: Address }[] },
): Promise<Address> {
  return deployForwardingTable(l1Client, publicClient, {
    owner: l1Client.account.address,
    rollupVersion: args.rollupVersion,
    beneficiary: l1Client.account.address,
    rows: args.rows.map(row => ({ ...row, intents: DEFAULT_FORWARDING_TABLE_INTENTS })),
  });
}
