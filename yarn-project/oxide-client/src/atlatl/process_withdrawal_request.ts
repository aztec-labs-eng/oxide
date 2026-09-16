// TODO(benesjan): Inline this all in withdrawal_completion.ts
import { Fr } from '@aztec/aztec.js/fields';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import type { TxHash } from '@aztec/stdlib/tx';

import { OxidePortalAbi } from '@oxide/l1-contracts/artifacts.js';
import { getWithdrawAndExecuteContentHash } from '@oxide/oxide-lib/content_hash.js';

import { type Hex, encodeFunctionData } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import type { L1SubmitContext } from '../types.js';
import { computeWithdrawalWitness, fromPublished, signWithdrawFinalization } from '../utils/withdrawal.js';

/** Build direct Portal calldata for one withdrawal published in `txHash`'s burn
 *  tx. `archiveRoot` names the archive the TEE signature anchors: any proven checkpoint whose archive covers
 *  the burn, or the freeze archive for a freeze-epoch withdrawal on a frozen portal.
 *  `withdrawalIndex` selects which entry in the burn tx's published-withdrawal log to finalise. */
export async function buildWithdrawalPortalCalldata(
  ctx: L1SubmitContext,
  args: {
    txHash: TxHash;
    archiveRoot: Fr;
    withdrawalIndex: number;
    userPayload: Buffer;
    relayerPayload: Buffer;
    messageIndexInTx?: number;
  },
): Promise<Hex> {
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
  const witness = await computeWithdrawalWitness({
    chain: ctx.chain,
    txHash: inputs.txHash,
    messageHash,
    messageIndexInTx: args.messageIndexInTx,
  });
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: inputs.txHash,
    anchorBlockHash: inputs.anchorBlockHash,
    withdrawalSignature: inputs.withdrawalSignature,
    archive,
    messageHash,
  });

  return encodeFunctionData({
    abi: OxidePortalAbi,
    functionName: 'withdraw',
    args: [
      {
        content: {
          executor: inputs.executor.toString() as Hex,
          userPayloadHash: inputs.userPayloadHash.toString() as Hex,
          amount: inputs.amount,
          proverTip: inputs.proverTip,
          randomness: inputs.randomness.toBigInt(),
        },
        userPayload: `0x${args.userPayload.toString('hex')}` as Hex,
        relayerPayload: `0x${args.relayerPayload.toString('hex')}` as Hex,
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
