import type { Address, PublicClient, WalletClient } from 'viem';

import { RegistryAbi, RegistryBytecode, RegistryLinkReferences } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { deploySIPAFactory } from './deploy_sipa_factory.js';
import { linkBytecode } from './link_bytecode.js';

/** Deploys the Registry and its linked `SIPAFactory` library; returns both so the library address can
 *  be persisted for source verification. */
export async function deployRegistry(
  walletClient: WalletClient,
  publicClient: PublicClient,
  verifier: Address,
  domainOwner: Address,
): Promise<{ registry: Address; sipaFactory: Address }> {
  const sipaFactory = await deploySIPAFactory(walletClient, publicClient);
  const registryBytecode = linkBytecode(RegistryBytecode, RegistryLinkReferences, {
    SIPAFactory: sipaFactory,
  });
  const registry = await deployContract(walletClient, publicClient, RegistryAbi, registryBytecode, [
    verifier,
    domainOwner,
  ]);
  return { registry, sipaFactory };
}
