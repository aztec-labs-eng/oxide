import { Fr } from '@aztec/aztec.js/fields';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import type { TxHash } from '@aztec/stdlib/tx';

import type { ProverClaim } from '@oxide/l1-contracts/oxide_portal.js';
import { getWithdrawAndExecuteContentHash } from '@oxide/oxide-lib/content_hash.js';

import type { Hex } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import type { L1SubmitContext } from '../types.js';
import { computeProverClaimWitness, fromPublished, signWithdrawFinalization } from '../utils/withdrawal.js';

/** Build a Portal `claimProverTips` request for a single withdrawal published in `txHash`'s burn tx.
 *  `withdrawalIndex` selects which `publish_withdrawal` log entry to claim. `archiveRoot` anchors the
 *  TEE finalization signature — any proven checkpoint whose archive covers the burn. `proofLength` is
 *  the shortest proof that proves the checkpoint containing the burn tx. */
export async function buildProverClaim(
  ctx: L1SubmitContext,
  args: {
    txHash: TxHash;
    archiveRoot: Fr;
    withdrawalIndex: number;
    proofLength: bigint;
  },
): Promise<ProverClaim> {
  const inputs = await fromPublished(ctx.chain, args.txHash, args.withdrawalIndex, ctx.l2Token);
  const archive = await resolveArchive(ctx.chain, args.archiveRoot);
  const messageHash = computeL2ToL1MessageHash({
    l2Sender: ctx.l2Token,
    l1Recipient: ctx.portal.address,
    content: getWithdrawAndExecuteContentHash(
      inputs.executor,
      inputs.userPayloadHash,
      inputs.amount,
      inputs.proverTip,
      inputs.randomness,
    ),
    rollupVersion: new Fr(await ctx.portal.getRollupVersion()),
    chainId: new Fr(ctx.portal.getChainId()),
  });
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: inputs.txHash,
    anchorBlockHash: inputs.anchorBlockHash,
    withdrawalSignature: inputs.withdrawalSignature,
    archive,
    messageHash,
  });

  const witness = await computeProverClaimWitness({
    chain: ctx.chain,
    txHash: inputs.txHash,
    messageHash,
    claimProofLength: args.proofLength,
  });

  const path = witness.path.map(p => p.toString() as Hex);
  return {
    claimArgs: {
      content: {
        executor: inputs.executor,
        userPayloadHash: inputs.userPayloadHash,
        amount: inputs.amount,
        proverTip: inputs.proverTip,
        randomness: inputs.randomness.toBigInt(),
      },
      checkpointNumber: archive.checkpointNumber,
      withdrawalId: finalization.withdrawalId,
      teeSignature: finalization.signature,
    },
    path,
    proofLength: args.proofLength,
    checkpointNumber: witness.checkpointNumber,
    epochNumber: witness.epochNumber,
    messageLeafIndex: witness.leafIndex,
  };
}
