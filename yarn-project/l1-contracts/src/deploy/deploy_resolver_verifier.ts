import type { Address, PublicClient, WalletClient } from 'viem';

import { ResolverVerifierAbi, ResolverVerifierBytecode, ResolverVerifierLinkReferences } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { deployZKTranscriptLib } from './deploy_zk_transcript_lib.js';
import { linkBytecode } from './link_bytecode.js';

/** Deploys the resolver-proof Honk verifier and its linked `ZKTranscriptLib`; returns both so the
 *  library address can be persisted for source verification. */
export async function deployResolverVerifier(
  walletClient: WalletClient,
  publicClient: PublicClient,
): Promise<{ verifier: Address; zkTranscriptLib: Address }> {
  const zkTranscriptLib = await deployZKTranscriptLib(walletClient, publicClient);
  const verifierBytecode = linkBytecode(ResolverVerifierBytecode, ResolverVerifierLinkReferences, {
    ZKTranscriptLib: zkTranscriptLib,
  });
  const verifier = await deployContract(walletClient, publicClient, ResolverVerifierAbi, verifierBytecode);
  return { verifier, zkTranscriptLib };
}
