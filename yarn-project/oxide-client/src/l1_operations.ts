import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import type { TxHash } from '@aztec/stdlib/tx';

import type { ContractWriteResult, DepositEvent, TEEPortalContract, WriteOptions } from '@oxide/l1-contracts';
import { computeStealthRecipientHash } from '@oxide/oxide-lib/content_hash.js';

import { resolveArchive } from './archive_ref.js';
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

/** Returned from {@link deposit}. Carries the portal's full `ContractWriteResult` (`txHash`,
 *  `receipt`), the decoded `Deposit` event when `waitForReceipt: true` (otherwise `undefined`),
 *  and the freshly-generated `messageSecret` the matching L2 claim must present. */
export type DepositResult = {
  /** Random secret bound to the L1 stealth-recipient hash; the L2 claim must present the same value. */
  messageSecret: Fr;
  /** Decoded Deposit event — undefined when `options.waitForReceipt` was not set. */
  event: DepositEvent | undefined;
} & ContractWriteResult;

/**
 * L1 deposit: locks `amount` of the underlying ERC20 in the portal, addressed (via stealth
 * recipient hash) to `recipient` on L2. `messageSecret` defaults to a fresh random value and is
 * returned so the matching L2 claim can present it.
 */
export async function deposit(
  portal: TEEPortalContract,
  args: {
    recipient: AztecAddress;
    amount: bigint;
    /** Defaults to `Fr.random()`. */
    messageSecret?: Fr;
  },
  options: WriteOptions = {},
): Promise<DepositResult> {
  const messageSecret = args.messageSecret ?? Fr.random();
  const recipientHash = computeStealthRecipientHash(messageSecret, args.recipient);
  const result = await portal.deposit(recipientHash, args.amount, options);
  return { messageSecret, ...result };
}

/**
 * L1 finalize for the normal (non-frozen) withdraw path. Self-contained: computes the L2 -> L1
 * membership witness, signs the withdrawal finalisation, and submits `TEEPortal.withdraw`.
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
 * witness, signs the frozen withdrawal finalisation, and submits `TEEPortal.refundWithdrawal`.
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
    l2Token: ctx.contract,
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
    /** L2 recipient bound into the deposit's stealth recipient hash. */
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
    contract: ctx.contract,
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
    l2Token: ctx.contract,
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
  const witness = await computeWithdrawalWitness(ctx.portal, {
    node: ctx.node,
    contract: ctx.contract,
    txHash: args.txHash,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    proverTip: args.proverTip,
    randomness: args.randomness,
  });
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
    // `refundWithdrawal` takes the sibling path twice — once for the outbox membership
    // proof, once for the freeze archive — per the portal ABI. They're equal when the message
    // lives at the freeze epoch.
    return await ctx.portal.refundWithdrawal(
      args.l1Recipient,
      args.amount,
      args.processorTip,
      args.proverTip,
      args.randomness,
      witness.epochNumber,
      witness.leafIndex,
      witness.siblingPath,
      witness.siblingPath,
      finalization.withdrawalId,
      finalization.signature,
      options,
    );
  }
  return await ctx.portal.withdraw(
    args.l1Recipient,
    args.amount,
    args.processorTip,
    args.proverTip,
    args.randomness,
    witness.epochNumber,
    witness.leafIndex,
    witness.siblingPath,
    archive.checkpointNumber,
    finalization.withdrawalId,
    finalization.signature,
    options,
  );
}
