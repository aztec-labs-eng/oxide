import type { Fr } from '@aztec/aztec.js/fields';
import type { TxHash } from '@aztec/stdlib/tx';

import { OxidePortalAbi } from '@oxide/l1-contracts/artifacts.js';

import { type Hex, encodeFunctionData } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import type { L1SubmitContext } from '../types.js';
import { computeWithdrawalWitness, fromPublished, signWithdrawFinalization } from '../utils/withdrawal.js';

/** Build a `Pool.relayExit` request for one withdrawal published in `txHash`'s burn
 *  tx. `archiveRoot` names the archive the TEE signature anchors: any proven checkpoint whose archive covers
 *  the burn, or the freeze archive for a freeze-epoch withdrawal on a frozen portal.
 *  `withdrawalIndex` selects which entry in the burn tx's published-withdrawal log to finalise. */
export async function buildProcessWithdrawalRequest(
  ctx: L1SubmitContext,
  args: { txHash: TxHash; archiveRoot: Fr; withdrawalIndex: number; messageIndexInTx?: number },
): Promise<Hex> {
  const inputs = await fromPublished(ctx.chain, args.txHash, args.withdrawalIndex, ctx.l2Token);
  const archive = await resolveArchive(ctx.chain, args.archiveRoot);
  const witness = await computeWithdrawalWitness(ctx.portal, {
    chain: ctx.chain,
    l2Token: ctx.l2Token,
    txHash: inputs.txHash,
    l1Recipient: inputs.l1Recipient,
    amount: inputs.amount,
    processorTip: inputs.processorTip,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
    messageIndexInTx: args.messageIndexInTx,
  });
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: inputs.txHash,
    anchorBlockHash: inputs.anchorBlockHash,
    withdrawalSignature: inputs.withdrawalSignature,
    archive,
    l1Recipient: inputs.l1Recipient,
    amount: inputs.amount,
    processorTip: inputs.processorTip,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
  });

  return encodeFunctionData({
    abi: OxidePortalAbi,
    functionName: 'withdraw',
    args: [
      {
        content: {
          recipient: inputs.l1Recipient.toString() as Hex,
          amount: inputs.amount,
          processorTip: inputs.processorTip,
          proverTip: inputs.proverTip,
          randomness: inputs.randomness.toBigInt(),
        },
        epochNumber: BigInt(witness.epochNumber),
        numCheckpointsInEpoch: witness.numCheckpointsInEpoch,
        leafIndex: witness.leafIndex,
        path: witness.siblingPath.map(p => p.toString() as Hex),
        checkpointNumber: BigInt(archive.checkpointNumber),
        withdrawalId: finalization.withdrawalId.toString() as Hex,
        teeSignature: finalization.signature.toString() as Hex,
      },
    ],
  });
}
