import type { Fr } from '@aztec-labs/aztec.js/fields';

import type { ProverClaim } from '@oxide/l1-contracts/oxide_portal.js';

import type { Hex } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import type { L1SubmitContext } from '../types.js';
import { computeProverClaimWitness, resolveWithdrawalInputs, signWithdrawFinalization } from '../utils/withdrawal.js';
import type { WithdrawalInTx } from '../withdrawal_in_tx.js';

/** Build a Portal `claimProverTips` request for one withdrawal (for example a relay request), verified
 *  against its source tx. `archiveRoot` anchors the TEE finalization signature — any proven checkpoint whose archive
 *  covers the initiation. `proofLength` is the shortest proof that proves the checkpoint of the initiation tx. */
export async function buildProverClaim(
  ctx: L1SubmitContext,
  args: {
    withdrawal: WithdrawalInTx;
    archiveRoot: Fr;
    proofLength: bigint;
  },
): Promise<ProverClaim> {
  const inputs = await resolveWithdrawalInputs(ctx, args.withdrawal);
  const archive = await resolveArchive(ctx.chain, args.archiveRoot);
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: inputs.txHash,
    anchorBlockHash: inputs.anchorBlockHash,
    withdrawalSignature: inputs.withdrawalSignature,
    archive,
    messageHash: inputs.messageHash,
  });

  const witness = await computeProverClaimWitness({
    chain: ctx.chain,
    txHash: inputs.txHash,
    messageHash: inputs.messageHash,
    claimProofLength: args.proofLength,
    messageIndexInTx: inputs.messageIndexInTx,
  });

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
    path: witness.path.map(p => p.toString() as Hex),
    proofLength: args.proofLength,
    checkpointNumber: witness.checkpointNumber,
    epochNumber: witness.epochNumber,
    messageLeafIndex: witness.leafIndex,
  };
}
