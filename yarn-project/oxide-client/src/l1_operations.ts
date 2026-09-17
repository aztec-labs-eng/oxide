import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import type { TxHash } from '@aztec/stdlib/tx';

import type { ContractWriteResult, DepositEvent, OxidePortalContract, WriteOptions } from '@oxide/l1-contracts';
import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import type { RefundOwner } from '@oxide/oxide-lib/refund_authorization.js';
import type { WithdrawalRecord } from '@oxide/oxide-lib/types.js';

import { resolveArchive, resolveBurnCheckpointArchive } from './archive_ref.js';
import { buildFrozenDepositRefundProof } from './frozen_deposit.js';
import { buildFrozenNotesRefundProof } from './frozen_notes.js';
import type { NullificationEffectData, SpendMetadataResolver } from './token_operations_collector.js';
import type { L1SubmitContext } from './types.js';
import { buildUnprocessedDepositRefundProof } from './unprocessed_deposit.js';
import {
  type WithdrawInitiation,
  type WithdrawalInputs,
  computeWithdrawalWitness,
  signWithdrawFinalization,
} from './utils/withdrawal.js';
import { fetchAnchorBlockHash, fromInitiation } from './withdrawal_record.js';

export type { L1SubmitContext } from './types.js';
export type { WithdrawInitiation } from './utils/withdrawal.js';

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
 * L1 finalize for the withdraw path. The burn's checkpoint must
 * already be proven on L1 so the outbox witness is available.
 */
export async function withdraw(
  ctx: L1SubmitContext,
  args: {
    initiation: WithdrawInitiation;
    /** Archive the signature anchors. Defaults to the burn's own checkpoint archive. Pass an explicit root only to
     *  anchor elsewhere — any proven checkpoint whose archive contains the burn works, and for a frozen portal the
     *  anchor must be at or before the freeze. */
    archiveRoot?: Fr;
    /** Index of the withdrawal to finalize within `initiation.tokenOperation.withdrawals`. A burn tx may emit
     *  multiple withdrawals; the caller must pick one explicitly. */
    withdrawalIndex: number;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    {
      txHash: args.initiation.receipt.txHash,
      anchorBlockHash: await args.initiation.tokenOperation.anchorBlockHeader.hash(),
      withdrawal: fromInitiation(args.initiation, args.withdrawalIndex),
      archiveRoot: args.archiveRoot,
    },
    options,
  );
}

/**
 * L1 finalize for the withdraw path, when the caller kept only the withdrawal record — recovered from its
 * `Withdraw` event or from its L1 operation. The burn tx's epoch must already be proven on L1 so the outbox
 * witness is available.
 */
export async function withdrawRecord(
  ctx: L1SubmitContext,
  args: {
    /** Hash of the L2 transaction that burned the withdrawal. */
    txHash: TxHash;
    withdrawal: WithdrawalRecord;
    /** Archive the signature anchors. Defaults to the burn's own checkpoint archive. Pass an explicit root only to
     *  anchor elsewhere — any proven checkpoint whose archive contains the burn works, and for a frozen portal the
     *  anchor must be at or before the freeze. */
    archiveRoot?: Fr;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    {
      txHash: args.txHash,
      anchorBlockHash: await fetchAnchorBlockHash(ctx.chain, args.txHash, ctx.l2Token),
      withdrawal: args.withdrawal,
      archiveRoot: args.archiveRoot,
    },
    options,
  );
}

export async function refundFrozenNotes(
  ctx: L1SubmitContext,
  args: {
    l1Recipient: EthAddress;
    notesToRefund: NullificationEffectData[];
    owner: RefundOwner;
    resolveSpendMetadata: SpendMetadataResolver;
    /** User-funded tip the L1 portal deducts from the refund amount. Defaults to 0n. */
    processorTip?: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const processorTip = args.processorTip ?? 0n;
  const archive = await resolveArchive(ctx.chain, await ctx.portal.getFreezeArchive());
  const { proof, finalization } = await buildFrozenNotesRefundProof(ctx.portal, {
    chain: ctx.chain,
    signer: ctx.signer,
    l2Token: ctx.l2Token,
    archive,
    l1Recipient: args.l1Recipient,
    processorTip,
    notes: args.notesToRefund,
    owner: args.owner,
    resolveSpendMetadata: args.resolveSpendMetadata,
  });
  const amount = args.notesToRefund.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
  return await ctx.portal.refundFrozenNotes(
    args.l1Recipient,
    amount,
    processorTip,
    finalization.nullifiers,
    proof,
    finalization.signature,
    options,
  );
}

export async function refundFrozenDeposit(
  ctx: L1SubmitContext,
  args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip?: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: RefundOwner;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageKey: Fr;
    messageLeafIndex: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const processorTip = args.processorTip ?? 0n;
  const archive = await resolveArchive(ctx.chain, await ctx.portal.getFreezeArchive());
  const { proof, finalization } = await buildFrozenDepositRefundProof(ctx.portal, {
    chain: ctx.chain,
    signer: ctx.signer,
    l2Token: ctx.l2Token,
    archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip,
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient: args.l2Recipient,
    l2RecipientMasterNullifierHidingKey: args.l2RecipientMasterNullifierHidingKey,
    messageKey: args.messageKey,
    messageLeafIndex: args.messageLeafIndex,
  });
  return await ctx.portal.refundFrozenDeposit(
    args.l1Recipient,
    args.amount,
    processorTip,
    finalization.siloedNullifier,
    proof,
    finalization.signature,
    options,
  );
}

export async function refundUnprocessedDeposit(
  ctx: L1SubmitContext,
  args: {
    l1Recipient: EthAddress;
    amount: bigint;
    /** User-funded tip the L1 portal deducts from `amount`. Defaults to 0n. */
    processorTip?: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: RefundOwner;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageLeafIndex: bigint;
    inboxSiblingPath: Fr[];
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const processorTip = args.processorTip ?? 0n;
  const frozenArchive = await resolveArchive(ctx.chain, await ctx.portal.getFreezeArchive());
  const { proof, finalization } = await buildUnprocessedDepositRefundProof(ctx.portal, {
    chain: ctx.chain,
    signer: ctx.signer,
    l2Token: ctx.l2Token,
    frozenArchive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip,
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient: args.l2Recipient,
    l2RecipientMasterNullifierHidingKey: args.l2RecipientMasterNullifierHidingKey,
    messageLeafIndex: args.messageLeafIndex,
  });
  return await ctx.portal.refundUnprocessedDeposit(
    args.l1Recipient,
    args.amount,
    processorTip,
    finalization.siloedNullifier,
    finalization.messageHash,
    args.messageLeafIndex,
    args.inboxSiblingPath,
    proof,
    finalization.signature,
    options,
  );
}

/**
 * Workhorse for `withdraw` / `withdrawRecord`. Resolves the archive, computes the L2->L1 outbox
 * membership witness, signs the finalisation, and submits `OxidePortal.withdraw`.
 */
async function submitWithdrawal(
  ctx: L1SubmitContext,
  args: WithdrawalInputs & { archiveRoot?: Fr },
  options: WriteOptions,
): Promise<ContractWriteResult> {
  const { withdrawal } = args;
  const archiveRoot = args.archiveRoot ?? (await resolveBurnCheckpointArchive(ctx.chain, args.txHash));
  const archive = await resolveArchive(ctx.chain, archiveRoot);
  const messageHash = computeL2ToL1MessageHash({
    l2Sender: ctx.l2Token,
    l1Recipient: ctx.portal.address,
    content: getWithdrawContentHash(
      withdrawal.l1Recipient,
      withdrawal.amount,
      withdrawal.processorTip,
      withdrawal.proverTip,
      withdrawal.randomness,
    ),
    rollupVersion: new Fr(await ctx.portal.getRollupVersion()),
    chainId: new Fr(ctx.portal.getChainId()),
  });
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: args.txHash,
    anchorBlockHash: args.anchorBlockHash,
    withdrawalSignature: withdrawal.signature,
    archive,
    messageHash,
  });

  const witness = await computeWithdrawalWitness({
    chain: ctx.chain,
    txHash: args.txHash,
    messageHash,
  });
  return await ctx.portal.withdraw(
    withdrawal.l1Recipient,
    withdrawal.amount,
    withdrawal.processorTip,
    withdrawal.proverTip,
    withdrawal.randomness,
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
