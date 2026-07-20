import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import type { TxHash } from '@aztec/stdlib/tx';

import type { ContractWriteResult, DepositEvent, OxidePortalContract, WriteOptions } from '@oxide/l1-contracts';
import { computeRecipientHash } from '@oxide/oxide-lib/content_hash.js';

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
  fromInitiation,
  fromPublished,
  signWithdrawFinalization,
} from './utils/withdrawal.js';

export type { L1SubmitContext } from './types.js';
export type { WithdrawInitiation } from './utils/withdrawal.js';

export type DepositResult = {
  /** Decoded Deposit event — undefined when `options.waitForReceipt` was not set. */
  event: DepositEvent | undefined;
} & ContractWriteResult;

export function deposit(
  portal: OxidePortalContract,
  args: {
    recipient: AztecAddress;
    amount: bigint;
    messageSecret: Fr;
  },
  options: WriteOptions = {},
): Promise<DepositResult> {
  const recipientHash = computeRecipientHash(args.messageSecret, args.recipient);
  return portal.deposit(recipientHash, args.amount, options);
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
    { ...(await fromInitiation(args.initiation, args.withdrawalIndex)), archiveRoot: args.archiveRoot },
    options,
  );
}

/**
 * L1 finalize for the withdraw path, when the caller only has the burn tx hash. The burn tx's epoch must already be
 * proven on L1 so the outbox witness is available.
 */
export async function withdrawPublished(
  ctx: L1SubmitContext,
  args: {
    /** Hash of the L2 transaction that published and burned the withdrawal. */
    txHash: TxHash;
    /** Archive the signature anchors. Defaults to the burn's own checkpoint archive. Pass an explicit root only to
     *  anchor elsewhere — any proven checkpoint whose archive contains the burn works, and for a frozen portal the
     *  anchor must be at or before the freeze. */
    archiveRoot?: Fr;
    /** Index of the published withdrawal entry to finalize. A burn tx may emit multiple
     *  withdrawals; the caller must pick one explicitly. */
    withdrawalIndex: number;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    { ...(await fromPublished(ctx.node, args.txHash, args.withdrawalIndex)), archiveRoot: args.archiveRoot },
    options,
  );
}

export async function refundFrozenNotes(
  ctx: L1SubmitContext,
  args: {
    l1Recipient: EthAddress;
    /** Note that notes may mix multiple owners as each is validated against its own owner's keys. */
    notesToRefund: NullificationEffectData[];
    resolveSpendMetadata: SpendMetadataResolver;
    /** User-funded tip the L1 portal deducts from the refund amount. Defaults to 0n. */
    processorTip?: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const processorTip = args.processorTip ?? 0n;
  const archive = await resolveArchive(ctx.node, await ctx.portal.getFreezeArchive());
  const { proof, finalization } = await buildFrozenNotesRefundProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    l2Token: ctx.l2Token,
    archive,
    l1Recipient: args.l1Recipient,
    processorTip,
    notes: args.notesToRefund,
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
    /** L1 address that will be refunded. */
    l1Recipient: EthAddress;
    /** Original deposit's locked amount. */
    amount: bigint;
    /** User-funded tip the L1 portal deducts from `amount`. Defaults to 0n. */
    processorTip?: bigint;
    /** Stealth secret the depositor passed at deposit time. */
    messageSecret: Fr;
    /** L2 recipient bound into the deposit's recipient hash. */
    l2Recipient: AztecAddress;
    /** `l2Recipient`'s full address preimage. The circuit asserts it hashes to `l2Recipient`. */
    l2RecipientAddressPreimage: CompleteAddress;
    /** `l2Recipient`'s master tagging secret key (`tsk_m`). Used to sign the second-factor digest. */
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    /** `messageKey` from the deposit's `Deposit` event. */
    messageKey: Fr;
    /** `leafIndex` from the deposit's `Deposit` event. */
    messageLeafIndex: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const processorTip = args.processorTip ?? 0n;
  const archive = await resolveArchive(ctx.node, await ctx.portal.getFreezeArchive());
  const { proof, finalization } = await buildFrozenDepositRefundProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    l2Token: ctx.l2Token,
    archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip,
    messageSecret: args.messageSecret,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterTaggingSecretKey: args.l2RecipientMasterTaggingSecretKey,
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
    messageSecret: Fr;
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    messageLeafIndex: bigint;
    inboxSiblingPath: Fr[];
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const processorTip = args.processorTip ?? 0n;
  const frozenArchive = await resolveArchive(ctx.node, await ctx.portal.getFreezeArchive());
  const { proof, finalization } = await buildUnprocessedDepositRefundProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    l2Token: ctx.l2Token,
    frozenArchive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip,
    messageSecret: args.messageSecret,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterTaggingSecretKey: args.l2RecipientMasterTaggingSecretKey,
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
 * Workhorse for `withdraw` / `withdrawPublished`. Resolves the archive, computes the L2->L1 outbox
 * membership witness, signs the finalisation, and submits `OxidePortal.withdraw`.
 */
async function submitWithdrawal(
  ctx: L1SubmitContext,
  args: WithdrawalInputs & { archiveRoot?: Fr },
  options: WriteOptions,
): Promise<ContractWriteResult> {
  const archiveRoot = args.archiveRoot ?? (await resolveBurnCheckpointArchive(ctx.node, args.txHash));
  const archive = await resolveArchive(ctx.node, archiveRoot);
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: args.txHash,
    anchorBlockHash: args.anchorBlockHash,
    withdrawalSignature: args.withdrawalSignature,
    archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    proverTip: args.proverTip,
    randomness: args.randomness,
  });

  const witness = await computeWithdrawalWitness(ctx.portal, {
    node: ctx.node,
    l2Token: ctx.l2Token,
    txHash: args.txHash,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    proverTip: args.proverTip,
    randomness: args.randomness,
  });
  return await ctx.portal.withdraw(
    args.l1Recipient,
    args.amount,
    args.processorTip,
    args.proverTip,
    args.randomness,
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
