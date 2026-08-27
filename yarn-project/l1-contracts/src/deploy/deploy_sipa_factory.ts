import type { Address, PublicClient, WalletClient } from 'viem';

import { SIPAFactoryAbi, SIPAFactoryBytecode } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

/**
 * Deploys the permanent `SIPAFactory`.
 *
 * `owner` is the key that may bless later intent implementations. Blessing is append-only, so this key can never
 * brick or redirect an existing SIPA, but it can add an implementation that farms the deposit subsidy — it belongs
 * in cold storage, not on the deployer.
 */
export function deploySIPAFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  owner: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, SIPAFactoryAbi, SIPAFactoryBytecode, [owner]);
}
