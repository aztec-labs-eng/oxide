import type { Fr } from '@aztec/aztec.js/fields';
import type { TxHash } from '@aztec/stdlib/tx';

import type { ProverClaim } from '@oxide/l1-contracts/oxide_portal.js';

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
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: inputs.txHash,
    anchorBlockHash: inputs.anchorBlockHash,
    withdrawalSignature: inputs.withdrawalSignature,
    archive,
    executor: inputs.executor,
    userPayloadHash: inputs.userPayloadHash,
    amount: inputs.amount,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
  });

  const witness = await computeProverClaimWitness(ctx.portal, {
    chain: ctx.chain,
    l2Token: ctx.l2Token,
    txHash: inputs.txHash,
    executor: inputs.executor,
    userPayloadHash: inputs.userPayloadHash,
    amount: inputs.amount,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
    claimProofLength: args.proofLength,
  });

  const path = witness.path.map(p => p.toString() as Hex);
  return {
    args: {
      content: {
        executor: inputs.executor.toString() as Hex,
        userPayloadHash: inputs.userPayloadHash.toString() as Hex,
        amount: inputs.amount,
        proverTip: inputs.proverTip,
        randomness: inputs.randomness.toBigInt(),
      },
      checkpointNumber: BigInt(archive.checkpointNumber),
      withdrawalId: finalization.withdrawalId.toString() as Hex,
      teeSignature: finalization.signature.toString() as Hex,
    },
    path,
    proofLength: args.proofLength,
    messageCheckpointNumber: witness.checkpointNumber,
    epochNumber: witness.epochNumber,
    messageLeafIndex: witness.leafIndex,
  };
}
