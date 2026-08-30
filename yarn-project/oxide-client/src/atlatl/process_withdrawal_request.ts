import type { Fr } from '@aztec/aztec.js/fields';
import type { TxHash } from '@aztec/stdlib/tx';

import { OxidePortalAbi } from '@oxide/l1-contracts/artifacts.js';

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
  const witness = await computeWithdrawalWitness(ctx.portal, {
    chain: ctx.chain,
    l2Token: ctx.l2Token,
    txHash: inputs.txHash,
    executor: inputs.executor,
    userPayloadHash: inputs.userPayloadHash,
    amount: inputs.amount,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
    messageIndexInTx: args.messageIndexInTx,
  });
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

  return encodeFunctionData({
    abi: OxidePortalAbi,
    functionName: 'finalize',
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
