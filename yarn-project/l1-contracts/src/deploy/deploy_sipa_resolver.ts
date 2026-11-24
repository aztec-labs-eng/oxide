import type { Address, PublicClient, WalletClient } from 'viem';

import { SIPAResolverAbi, SIPAResolverBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/** The resolver: it predicts deposit SIPAs on `depositSIPAFactory`, which pins their forwarding table. */
export function deploySIPAResolver(
  walletClient: WalletClient,
  publicClient: PublicClient,
  nameRegistry: Address,
  depositSIPAFactory: Address,
  verifier: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, SIPAResolverAbi, SIPAResolverBytecode, [
    nameRegistry,
    depositSIPAFactory,
    verifier,
  ]);
}
