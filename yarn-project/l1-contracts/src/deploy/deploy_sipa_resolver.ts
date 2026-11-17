import type { Address, PublicClient, WalletClient } from 'viem';

import { SIPAResolverAbi, SIPAResolverBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/** The resolver: it predicts deposit SIPAs on `depositSIPAFactory`, on the tables that `owner` approves. */
export function deploySIPAResolver(
  walletClient: WalletClient,
  publicClient: PublicClient,
  nameRegistry: Address,
  depositSIPAFactory: Address,
  verifier: Address,
  owner: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, SIPAResolverAbi, SIPAResolverBytecode, [
    nameRegistry,
    depositSIPAFactory,
    verifier,
    owner,
  ]);
}

/** Approve `forwardingTable` on the resolver, so it resolves names to SIPAs on it. `walletClient` must sign as owner. */
export async function approveForwardingTable(
  walletClient: WalletClient,
  publicClient: PublicClient,
  sipaResolver: Address,
  forwardingTable: Address,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: sipaResolver,
    abi: SIPAResolverAbi,
    functionName: 'approveTable',
    args: [forwardingTable],
  } as never);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`SIPAResolver.approveTable(${forwardingTable}) reverted in tx ${hash}`);
  }
}
