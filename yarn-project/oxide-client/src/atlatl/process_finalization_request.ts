import type { Fr } from '@aztec-labs/aztec.js/fields';

import { OxidePortalAbi } from '@oxide/l1-contracts/artifacts.js';

import { type Hex, encodeFunctionData } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import {
  type WithdrawalPortalContext,
  computeWithdrawalWitness,
  resolveWithdrawalInputs,
  signWithdrawFinalization,
} from '../utils/withdrawal.js';
import type { WithdrawalInTx } from '../withdrawal_in_tx.js';

/** What {@link buildWithdrawalPortalCalldata} reads from its context. A client can give the portal identity it knows
 *  without an L1 client. */
export type WithdrawalPortalCalldataContext = WithdrawalPortalContext;

/** Build direct Portal calldata for one withdrawal (for example a relay request, or a withdrawal the
 *  owner recovered), verified against its source tx. The relayer uses it, and external clients use it too: the zk.money
 *  wallet self-finalizes with it. `archiveRoot` names the archive the TEE signature anchors: any proven checkpoint
 *  whose archive covers the initiation, or the freeze archive for a freeze-epoch withdrawal on a frozen portal. */
export async function buildWithdrawalPortalCalldata(
  ctx: WithdrawalPortalCalldataContext,
  args: {
    withdrawal: WithdrawalInTx;
    archiveRoot: Fr;
    relayerPayload: Buffer;
  },
): Promise<Hex> {
  const inputs = await resolveWithdrawalInputs(ctx, args.withdrawal);
  const archive = await resolveArchive(ctx.chain, args.archiveRoot);
  const witness = await computeWithdrawalWitness({
    chain: ctx.chain,
    txHash: inputs.txHash,
    messageHash: inputs.messageHash,
    messageIndexInTx: inputs.messageIndexInTx,
  });
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: inputs.txHash,
    anchorBlockHash: inputs.anchorBlockHash,
    withdrawalSignature: inputs.withdrawalSignature,
    archive,
    messageHash: inputs.messageHash,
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
        userPayload: `0x${inputs.userPayload.toString('hex')}` as Hex,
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
