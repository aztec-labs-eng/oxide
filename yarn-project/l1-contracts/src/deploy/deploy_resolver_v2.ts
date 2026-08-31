import type { Address, PublicClient, WalletClient } from 'viem';

import {
  DepositSIPAV2Abi,
  DepositSIPAV2Bytecode,
  HashToG1Abi,
  HashToG1Bytecode,
  PairingAbi,
  PairingBytecode,
  Poseidon2Abi,
  Poseidon2Bytecode,
  ResolverV2Abi,
  ResolverV2Bytecode,
  ResolverV2LinkReferences,
} from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { linkBytecode } from './link_bytecode.js';

/** The v2 resolution deployment: the module, the deposit-intent implementation it predicts, and its libraries. */
export type ResolverV2Deployment = {
  resolverV2: Address;
  depositSIPAV2Implementation: Address;
  /** The linked libraries, recorded for `forge verify --libraries`. */
  libraries: { pairing: Address; hashToG1: Address; poseidon2: Address };
};

/**
 * Deploys the SIPA v2 resolution stack: the three public-entry-point libraries (`Pairing`, `HashToG1`, `Poseidon2`),
 * the standalone `DepositSIPAV2` implementation, and the library-linked `ResolverV2` module. The module does not
 * resolve anything until the registry owner points `NameRegistry.updateResolver` at it.
 */
export async function deployResolverV2Stack(
  walletClient: WalletClient,
  publicClient: PublicClient,
  nameRegistry: Address,
  sipaFactory: Address,
): Promise<ResolverV2Deployment> {
  const pairing = await deployContract(walletClient, publicClient, PairingAbi, PairingBytecode);
  const hashToG1 = await deployContract(walletClient, publicClient, HashToG1Abi, HashToG1Bytecode);
  const poseidon2 = await deployContract(walletClient, publicClient, Poseidon2Abi, Poseidon2Bytecode);
  const depositSIPAV2Implementation = await deployContract(
    walletClient,
    publicClient,
    DepositSIPAV2Abi,
    DepositSIPAV2Bytecode,
  );
  const bytecode = linkBytecode(ResolverV2Bytecode, ResolverV2LinkReferences, {
    Pairing: pairing,
    HashToG1: hashToG1,
    Poseidon2: poseidon2,
  });
  const resolverV2 = await deployContract(walletClient, publicClient, ResolverV2Abi, bytecode, [
    nameRegistry,
    sipaFactory,
    depositSIPAV2Implementation,
  ]);
  return { resolverV2, depositSIPAV2Implementation, libraries: { pairing, hashToG1, poseidon2 } };
}
