import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import type { TxHash } from '@aztec/stdlib/tx';

import type { ContractWriteResult, DepositEvent, OxidePortalContract, WriteOptions } from '@oxide/l1-contracts';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';

import { resolveArchive } from './archive_ref.js';
import { buildFrozenDepositRefundProof } from './frozen_deposit.js';
import { buildFrozenNotesRefundProof } from './frozen_notes.js';
import type { NullificationEffectData, SpendMetadataResolver } from './token_operations_collector.js';
import type { L1SubmitContext } from './types.js';
import { buildUnprocessedDepositRefundProof } from './unprocessed_deposit.js';
import {
  type WithdrawInitiation,
  type WithdrawalInputs,
  computeFrozenWithdrawalWitness,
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
 * L1 finalize for the normal (non-frozen) withdraw path. Self-contained: computes the L2 -> L1
 * membership witness, signs the withdrawal finalisation, and submits `OxidePortal.withdraw`.
 *
 * Caller must have already proven the burn block on L1 (so the outbox witness is available) and
 * supplies the archive root (e.g. `rollup.archiveAt(burnCheckpoint)`); the helper resolves it to
 * an `ArchiveRef` via `resolveArchive`, which requires the block whose `lastArchive` matches the
 * root to be on the node.
 */
export async function withdraw(
  ctx: L1SubmitContext,
  args: {
    initiation: WithdrawInitiation;
    /** Archive root the burn block belongs to (e.g. the rollup's current proven checkpoint). */
    archiveRoot: Fr;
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
 * L1 finalize for the normal (non-frozen) withdraw path, when the caller only has the burn tx
 * hash. The burn tx's epoch must already be proven on L1 so the outbox witness is available; the
 * caller resolves the archive that contains the burn (typically `rollup.archiveAt(burnCheckpoint)`).
 * `withdrawalIndex` selects which `publish_withdrawal` log entry to finalize (the burn tx may emit up
 * to `MAX_L2_TO_L1_MSGS_PER_TX` of them).
 */
export async function withdrawPublished(
  ctx: L1SubmitContext,
  args: {
    /** Hash of the L2 transaction that published and burned the withdrawal. */
    txHash: TxHash;
    /** Archive root the burn block belongs to (e.g. the rollup's current proven checkpoint). */
    archiveRoot: Fr;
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

/**
 * L1 finalize for the frozen-withdraw path. Self-contained: computes the L2 -> L1 membership
 * witness, signs the frozen withdrawal finalisation, and submits `OxidePortal.refundWithdrawal`.
 */
export async function refundWithdrawal(
  ctx: L1SubmitContext,
  args: {
    initiation: WithdrawInitiation;
    /** Index of the withdrawal to finalize within `initiation.tokenOperation.withdrawals`. A burn tx may emit
     *  multiple withdrawals; the caller must pick one explicitly. */
    withdrawalIndex: number;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    {
      ...(await fromInitiation(args.initiation, args.withdrawalIndex)),
      archiveRoot: await ctx.portal.getFreezeArchive(),
      frozen: true,
    },
    options,
  );
}

/**
 * L1 finalize for the frozen-withdraw path, when the caller only has the burn tx hash. The burn
 * must have been proven before the portal froze so its message is present in the frozen outbox
 * boundary. `withdrawalIndex` selects which published withdrawal entry to finalize.
 */
export async function refundPublishedWithdrawal(
  ctx: L1SubmitContext,
  args: {
    /** Hash of the L2 transaction that published and burned the withdrawal. */
    txHash: TxHash;
    /** Index of the published withdrawal entry to finalize. A burn tx may emit multiple
     *  withdrawals; the caller must pick one explicitly. */
    withdrawalIndex: number;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    {
      ...(await fromPublished(ctx.node, args.txHash, args.withdrawalIndex)),
      archiveRoot: await ctx.portal.getFreezeArchive(),
      frozen: true,
    },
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
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip?: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageKey: Fr;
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
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterTaggingSecretKey: args.l2RecipientMasterTaggingSecretKey,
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
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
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
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterTaggingSecretKey: args.l2RecipientMasterTaggingSecretKey,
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
 * Workhorse for the four withdraw wrappers. Resolves the archive, computes the L2->L1 outbox
 * membership witness, signs the withdrawal finalisation, then dispatches to the right portal method
 * (`withdraw` for `frozen: false`, `refundWithdrawal` for `frozen: true`).
 */
async function submitWithdrawal(
  ctx: L1SubmitContext,
  args: WithdrawalInputs & { archiveRoot: Fr; frozen?: boolean },
  options: WriteOptions,
): Promise<ContractWriteResult> {
  const archive = await resolveArchive(ctx.node, args.archiveRoot);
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

  if (args.frozen) {
    const witness = await computeFrozenWithdrawalWitness(ctx.portal, {
      node: ctx.node,
      l2Token: ctx.l2Token,
      txHash: args.txHash,
      l1Recipient: args.l1Recipient,
      amount: args.amount,
      processorTip: args.processorTip,
      proverTip: args.proverTip,
      randomness: args.randomness,
    });
    return await ctx.portal.refundWithdrawal(
      args.l1Recipient,
      args.amount,
      args.processorTip,
      args.proverTip,
      args.randomness,
      witness.epochNumber,
      witness.numCheckpointsInEpoch,
      witness.leafIndex,
      witness.frozenPath,
      witness.currentPath,
      finalization.withdrawalId,
      finalization.signature,
      options,
    );
  }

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
