import type { Address, PublicClient, WalletClient } from 'viem';

import { ForwardingTableAbi, ForwardingTableBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export function deployForwardingTable(
  walletClient: WalletClient,
  publicClient: PublicClient,
  owner: Address,
  rollupVersion: bigint,
  beneficiary: Address,
  rows: readonly { token: Address; portal: Address; tip: bigint; depositFee: bigint }[] = [],
): Promise<Address> {
  return deployContract(walletClient, publicClient, ForwardingTableAbi, ForwardingTableBytecode, [
    owner,
    rollupVersion,
    beneficiary,
    rows,
  ]);
}
