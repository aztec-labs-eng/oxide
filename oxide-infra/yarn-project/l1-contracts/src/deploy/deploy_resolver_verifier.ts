import type { Address, PublicClient, WalletClient } from 'viem';

import { ResolverVerifierAbi, ResolverVerifierBytecode, ResolverVerifierLinkReferences } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { deployZKTranscriptLib } from './deploy_zk_transcript_lib.js';
import { linkBytecode } from './link_bytecode.js';

export async function deployResolverVerifier(walletClient: WalletClient, publicClient: PublicClient): Promise<Address> {
  const zkTranscriptLibAddress = await deployZKTranscriptLib(walletClient, publicClient);
  const verifierBytecode = linkBytecode(ResolverVerifierBytecode, ResolverVerifierLinkReferences, {
    ZKTranscriptLib: zkTranscriptLibAddress,
  });
  return deployContract(walletClient, publicClient, ResolverVerifierAbi, verifierBytecode);
}
