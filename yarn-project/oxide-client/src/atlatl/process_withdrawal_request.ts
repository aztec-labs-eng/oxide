import type { Fr } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { TxHash } from '@aztec/stdlib/tx';

import type { ProcessWithdrawalRequest, WithdrawArgs } from '@oxide/l1-contracts/deposit_router.js';

import type { Hex } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import type { L1SubmitContext } from '../types.js';
import { computeWithdrawalWitness, fromPublished, signWithdrawFinalization } from '../utils/withdrawal.js';

/** Build a `Portal.processWithdrawal` request for a single withdrawal published in `txHash`'s burn
 *  tx. `archiveRoot` names the archive the TEE signature anchors: any proven checkpoint whose archive covers
 *  the burn, or the freeze archive for a freeze-epoch withdrawal on a frozen portal.
 *  `withdrawalIndex` selects which entry in the burn tx's published-withdrawal log to finalise. */
export async function buildProcessWithdrawalRequest(
  ctx: L1SubmitContext,
  args: { txHash: TxHash; archiveRoot: Fr; withdrawalIndex: number; messageIndexInTx?: number },
): Promise<ProcessWithdrawalRequest> {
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

  const withdrawArgs = buildWithdrawArgs({
    l1Recipient: inputs.l1Recipient,
    amount: inputs.amount,
    processorTip: inputs.processorTip,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
    epochNumber: BigInt(witness.epochNumber),
    numCheckpointsInEpoch: witness.numCheckpointsInEpoch,
    leafIndex: witness.leafIndex,
    siblingPath: witness.siblingPath,
    checkpointNumber: archive.checkpointNumber,
    withdrawalId: finalization.withdrawalId.toString() as Hex,
    teeSignature: finalization.signature.toString() as Hex,
  });

  return { args: withdrawArgs };
}

function buildWithdrawArgs(args: {
  l1Recipient: EthAddress;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  randomness: Fr;
  epochNumber: bigint;
  numCheckpointsInEpoch: bigint;
  leafIndex: bigint;
  siblingPath: Fr[];
  checkpointNumber: number;
  withdrawalId: Hex;
  teeSignature: Hex;
}): WithdrawArgs {
  return {
    content: {
      recipient: args.l1Recipient.toString() as Hex,
      amount: args.amount,
      processorTip: args.processorTip,
      proverTip: args.proverTip,
      randomness: args.randomness.toBigInt(),
    },
    epochNumber: args.epochNumber,
    numCheckpointsInEpoch: args.numCheckpointsInEpoch,
    leafIndex: args.leafIndex,
    path: args.siblingPath.map(p => p.toString() as Hex),
    checkpointNumber: BigInt(args.checkpointNumber),
    withdrawalId: args.withdrawalId,
    teeSignature: args.teeSignature,
  };
}
