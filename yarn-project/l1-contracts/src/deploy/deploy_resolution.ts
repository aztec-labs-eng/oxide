import type { Address, PublicClient, WalletClient } from 'viem';

import {
  ResolverRouterAbi,
  ResolverRouterBytecode,
  SIPAV1ResolutionProfileAbi,
  SIPAV1ResolutionProfileBytecode,
} from '../artifacts.js';
import { deployContract } from './deploy_contract.js';

export function deployResolverRouter(
  walletClient: WalletClient,
  publicClient: PublicClient,
  accountRegistry: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, ResolverRouterAbi, ResolverRouterBytecode, [accountRegistry]);
}

export function deploySipaV1ResolutionProfile(
  walletClient: WalletClient,
  publicClient: PublicClient,
  sipaFactory: Address,
  verifier: Address,
): Promise<Address> {
  return deployContract(walletClient, publicClient, SIPAV1ResolutionProfileAbi, SIPAV1ResolutionProfileBytecode, [
    sipaFactory,
    verifier,
  ]);
}
