import { Fr } from '@aztec/aztec.js/fields';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import type { TxHash } from '@aztec/stdlib/tx';

import type { WithdrawalCompletion } from '@oxide/l1-contracts/pool.js';
import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import type { WithdrawalRecord } from '@oxide/oxide-lib/types.js';

import type { Hex } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import type { L1SubmitContext } from '../types.js';
import { computeWithdrawalWitness, signWithdrawFinalization } from '../utils/withdrawal.js';
import { fetchAnchorBlockHash } from '../withdrawal_record.js';

/**
 * Everything a broadcast withdrawal is missing before it can settle: the outbox membership witness, the archive
 * the TEE signature anchors, and the finalization the enclave signs. `archiveRoot` names that archive — any proven
 * checkpoint whose archive covers the burn, or the freeze archive for a freeze-epoch withdrawal on a frozen portal.
 * `messageIndexInTx` disambiguates a message hash the burn tx emitted more than once.
 */
export async function buildWithdrawalCompletion(
  ctx: L1SubmitContext,
  args: { txHash: TxHash; archiveRoot: Fr; withdrawal: WithdrawalRecord; messageIndexInTx?: number },
): Promise<WithdrawalCompletion> {
  const archive = await resolveArchive(ctx.chain, args.archiveRoot);
  const messageHash = computeL2ToL1MessageHash({
    l2Sender: ctx.l2Token,
    l1Recipient: ctx.portal.address,
    content: getWithdrawContentHash(
      args.withdrawal.l1Recipient,
      args.withdrawal.amount,
      args.withdrawal.processorTip,
      args.withdrawal.proverTip,
      args.withdrawal.randomness,
    ),
    rollupVersion: new Fr(await ctx.portal.getRollupVersion()),
    chainId: new Fr(ctx.portal.getChainId()),
  });
  const witness = await computeWithdrawalWitness({
    chain: ctx.chain,
    txHash: args.txHash,
    messageHash,
    messageIndexInTx: args.messageIndexInTx,
  });
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: args.txHash,
    anchorBlockHash: await fetchAnchorBlockHash(ctx.chain, args.txHash, ctx.l2Token),
    withdrawalSignature: args.withdrawal.signature,
    archive,
    messageHash,
  });

  return {
    epochNumber: witness.epochNumber,
    numCheckpointsInEpoch: witness.numCheckpointsInEpoch,
    leafIndex: witness.leafIndex,
    path: witness.siblingPath,
    checkpointNumber: archive.checkpointNumber,
    withdrawalId: finalization.withdrawalId.toString() as Hex,
    teeSignature: finalization.signature.toString() as Hex,
  };
}
