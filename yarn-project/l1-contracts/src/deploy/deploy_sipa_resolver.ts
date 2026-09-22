import type { Address, PublicClient, WalletClient } from 'viem';

import {
  HashToG1Abi,
  HashToG1Bytecode,
  PairingAbi,
  PairingBytecode,
  Poseidon2Abi,
  Poseidon2Bytecode,
  SIPAResolverAbi,
  SIPAResolverBytecode,
  SIPAResolverLinkReferences,
} from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { linkBytecode } from './link_bytecode.js';

/** The resolution deployment: the module and the libraries linked into it. */
export type SIPAResolverDeployment = {
  sipaResolver: Address;
  /** The linked libraries, recorded for `forge verify --libraries`. */
  libraries: { pairing: Address; hashToG1: Address; poseidon2: Address };
};

/**
 * Deploys the resolution stack: the three public-entry-point libraries (`Pairing`, `HashToG1`, `Poseidon2`) and the
 * library-linked `Resolver` module. The intent implementations are version-scoped and belong to `01-l1`; the
 * module reads a portal's implementation off the factory per resolution.
 */
export async function deploySIPAResolver(
  walletClient: WalletClient,
  publicClient: PublicClient,
  nameRegistry: Address,
  sipaFactory: Address,
): Promise<SIPAResolverDeployment> {
  const pairing = await deployContract(walletClient, publicClient, PairingAbi, PairingBytecode);
  const hashToG1 = await deployContract(walletClient, publicClient, HashToG1Abi, HashToG1Bytecode);
  const poseidon2 = await deployContract(walletClient, publicClient, Poseidon2Abi, Poseidon2Bytecode);
  const bytecode = linkBytecode(SIPAResolverBytecode, SIPAResolverLinkReferences, {
    Pairing: pairing,
    HashToG1: hashToG1,
    Poseidon2: poseidon2,
  });
  const sipaResolver = await deployContract(walletClient, publicClient, SIPAResolverAbi, bytecode, [
    nameRegistry,
    sipaFactory,
  ]);
  return { sipaResolver, libraries: { pairing, hashToG1, poseidon2 } };
}
