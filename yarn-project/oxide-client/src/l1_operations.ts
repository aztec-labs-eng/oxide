import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { Fr, GrumpkinScalar } from '@aztec-labs/aztec.js/fields';

import type {
  ContractWriteResult,
  DepositEvent,
  ExecutorCall,
  OxidePortalContract,
  WriteOptions,
} from '@oxide/l1-contracts';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import type { RefundOwner } from '@oxide/oxide-lib/refund_authorization.js';

import { resolveArchive, resolveBurnCheckpointArchive } from './archive_ref.js';
import { PermanentError } from './errors.js';
import { buildFrozenDepositRefundProof } from './frozen_deposit.js';
import { buildFrozenNotesRefundProof } from './frozen_notes.js';
import type { NullificationEffectData, SpendMetadataResolver } from './token_operations_collector.js';
import type { L1SubmitContext } from './types.js';
import { buildUnprocessedDepositRefundProof } from './unprocessed_deposit.js';
import { computeWithdrawalWitness, resolveWithdrawalInputs, signWithdrawFinalization } from './utils/withdrawal.js';
import type { WithdrawalInTx } from './withdrawal_in_tx.js';

export type { L1SubmitContext } from './types.js';

export type DepositResult = {
  /** Decoded Deposit event — undefined when `options.waitForReceipt` was not set. */
  event: DepositEvent | undefined;
} & ContractWriteResult;

export async function deposit(
  portal: OxidePortalContract,
  args: {
    recipient: AztecAddress;
    amount: bigint;
    sharedSecretSalt: Fr;
  },
  options: WriteOptions = {},
): Promise<DepositResult> {
  const recipientCommitment = await computeRecipientCommitment(args.sharedSecretSalt, args.recipient);
  return portal.deposit(recipientCommitment, args.amount, options);
}

/**
 * L1 finalize for the withdraw path. `withdrawal` comes from `submit`, from the owner's recovered withdrawals, or from
 * a relay request; it is verified against its source tx. The initiation's checkpoint must already be proven on L1 so
 * the outbox witness is available.
 */
export async function withdraw(
  ctx: L1SubmitContext,
  args: {
    withdrawal: WithdrawalInTx;
    /** Archive the signature anchors. Defaults to the initiation's own checkpoint archive. Pass an explicit root only
     *  to anchor elsewhere — any proven checkpoint whose archive contains the initiation works, and for a frozen portal
     *  the anchor must be at or before the freeze. */
    archiveRoot?: Fr;
    relayerPayload: Buffer;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const inputs = await resolveWithdrawalInputs(ctx, args.withdrawal);
  const archiveRoot = args.archiveRoot ?? (await resolveBurnCheckpointArchive(ctx.chain, inputs.txHash));
  const archive = await resolveArchive(ctx.chain, archiveRoot);
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: inputs.txHash,
    anchorBlockHash: inputs.anchorBlockHash,
    withdrawalSignature: inputs.withdrawalSignature,
    archive,
    messageHash: inputs.messageHash,
  });
  if (await ctx.portal.isWithdrawalSpent(finalization.withdrawalId)) {
    throw new PermanentError(`Withdrawal ${inputs.messageHash} is already settled`);
  }

  const witness = await computeWithdrawalWitness({
    chain: ctx.chain,
    txHash: inputs.txHash,
    messageHash: inputs.messageHash,
    messageIndexInTx: inputs.messageIndexInTx,
  });
  return await ctx.portal.withdraw(
    inputs.executor,
    inputs.userPayloadHash,
    inputs.amount,
    inputs.proverTip,
    inputs.randomness,
    inputs.userPayload,
    args.relayerPayload,
    witness.epochNumber,
    witness.numCheckpointsInEpoch,
    witness.leafIndex,
    witness.siblingPath,
    archive.checkpointNumber,
    finalization.withdrawalId,
    finalization.signature,
    options,
  );
}

export async function refundFrozenNotes(
  ctx: L1SubmitContext,
  args: {
    /** Executor the portal hands the refund to, plus the payloads it runs. */
    executorCall: ExecutorCall;
    /** Note that notes may mix multiple owners as each is validated against its own owner's keys. */
    notesToRefund: NullificationEffectData[];
    owner: RefundOwner;
    resolveSpendMetadata: SpendMetadataResolver;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const archive = await resolveArchive(ctx.chain, await ctx.portal.getFreezeArchive());
  const { proof, finalization } = await buildFrozenNotesRefundProof(ctx.portal, {
    chain: ctx.chain,
    signer: ctx.signer,
    archive,
    executor: args.executorCall.executor,
    userPayloadHash: getUserPayloadHash(args.executorCall.userPayload),
    notes: args.notesToRefund,
    owner: args.owner,
    resolveSpendMetadata: args.resolveSpendMetadata,
  });
  const amount = args.notesToRefund.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
  return await ctx.portal.refundFrozenNotes(
    args.executorCall,
    amount,
    finalization.nullifiers,
    proof,
    finalization.signature,
    options,
  );
}

export async function refundFrozenDeposit(
  ctx: L1SubmitContext,
  args: {
    executorCall: ExecutorCall;
    amount: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: RefundOwner;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageKey: Fr;
    messageLeafIndex: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const archive = await resolveArchive(ctx.chain, await ctx.portal.getFreezeArchive());
  const { proof, finalization } = await buildFrozenDepositRefundProof(ctx.portal, {
    chain: ctx.chain,
    signer: ctx.signer,
    archive,
    executor: args.executorCall.executor,
    userPayloadHash: getUserPayloadHash(args.executorCall.userPayload),
    amount: args.amount,
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient: args.l2Recipient,
    l2RecipientMasterNullifierHidingKey: args.l2RecipientMasterNullifierHidingKey,
    messageKey: args.messageKey,
    messageLeafIndex: args.messageLeafIndex,
  });
  return await ctx.portal.refundFrozenDeposit(
    args.executorCall,
    args.amount,
    finalization.siloedNullifier,
    proof,
    finalization.signature,
    options,
  );
}

export async function refundUnprocessedDeposit(
  ctx: L1SubmitContext,
  args: {
    executorCall: ExecutorCall;
    amount: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: RefundOwner;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageLeafIndex: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const frozenArchive = await resolveArchive(ctx.chain, await ctx.portal.getFreezeArchive());
  const { proof, finalization } = await buildUnprocessedDepositRefundProof(ctx.portal, {
    chain: ctx.chain,
    signer: ctx.signer,
    frozenArchive,
    executor: args.executorCall.executor,
    userPayloadHash: getUserPayloadHash(args.executorCall.userPayload),
    amount: args.amount,
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient: args.l2Recipient,
    l2RecipientMasterNullifierHidingKey: args.l2RecipientMasterNullifierHidingKey,
    messageLeafIndex: args.messageLeafIndex,
  });
  return await ctx.portal.refundUnprocessedDeposit(
    args.executorCall,
    args.amount,
    finalization.siloedNullifier,
    finalization.messageHash,
    args.messageLeafIndex,
    proof,
    finalization.signature,
    options,
  );
}
