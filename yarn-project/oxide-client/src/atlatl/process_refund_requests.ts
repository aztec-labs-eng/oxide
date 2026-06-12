import type { AztecAddress, CompleteAddress } from '@aztec/aztec.js/addresses';
import type { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { TEEPortalAbi } from '@oxide/l1-contracts';
import type { ProcessWithdrawalRequest, RewardContext } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeAbiParameters, getAbiItem, toFunctionSelector } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import { buildFrozenDepositRefundProof } from '../frozen_deposit.js';
import { buildFrozenNotesRefundProof } from '../frozen_notes.js';
import type { NullificationEffectData, SpendMetadataResolver } from '../token_operations_collector.js';
import type { L1SubmitContext } from '../types.js';
import { buildUnprocessedDepositRefundProof } from '../unprocessed_deposit.js';

const FROZEN_NOTES_REFUND_ABI_ITEM = getAbiItem({ abi: TEEPortalAbi, name: 'refundFrozenNotes' });
const FROZEN_NOTES_REFUND_SELECTOR = toFunctionSelector(FROZEN_NOTES_REFUND_ABI_ITEM);

const FROZEN_DEPOSIT_REFUND_ABI_ITEM = getAbiItem({ abi: TEEPortalAbi, name: 'refundFrozenDeposit' });
const FROZEN_DEPOSIT_REFUND_SELECTOR = toFunctionSelector(FROZEN_DEPOSIT_REFUND_ABI_ITEM);

const UNPROCESSED_DEPOSIT_REFUND_ABI_ITEM = getAbiItem({ abi: TEEPortalAbi, name: 'refundUnprocessedDeposit' });
const UNPROCESSED_DEPOSIT_REFUND_SELECTOR = toFunctionSelector(UNPROCESSED_DEPOSIT_REFUND_ABI_ITEM);

/**
 * Build a `Pool.processWithdrawals` request for a single `refundFrozenNotes` operation against the
 * already-frozen portal.
 */
export async function buildProcessRefundFrozenNotesRequest(
  ctx: L1SubmitContext,
  args: {
    /** Root of the archive the proof verifies against. Defaults to `portal.getFreezeArchive()`. */
    archiveRoot?: Fr;
    /** L2 account whose notes are being escaped. */
    owner: AztecAddress;
    l1Recipient: EthAddress;
    /** Notes to escape, in spend order. Enumerate via `getFrozenNotesRefundCandidates`. */
    notes: NullificationEffectData[];
    /** User-funded tip the L1 portal deducts from the refund amount. */
    processorTip: bigint;
    resolveSpendMetadata: SpendMetadataResolver;
  },
): Promise<ProcessWithdrawalRequest> {
  const archiveRoot = args.archiveRoot ?? (await ctx.portal.getFreezeArchive());
  const archive = await resolveArchive(ctx.node, archiveRoot);
  const { proof, finalization } = await buildFrozenNotesRefundProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    contract: ctx.contract,
    archive,
    owner: args.owner,
    l1Recipient: args.l1Recipient,
    processorTip: args.processorTip,
    notes: args.notes,
    resolveSpendMetadata: args.resolveSpendMetadata,
  });
  const amount = args.notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);

  const callArgs = {
    recipient: args.l1Recipient.toString() as Hex,
    amount,
    processorTip: args.processorTip,
    nullifiers: finalization.nullifiers.map(n => n.toString() as Hex),
    proof: `0x${proof.toString('hex')}` as Hex,
    teeSignature: finalization.signature.toString() as Hex,
  };
  const processData = (FROZEN_NOTES_REFUND_SELECTOR +
    encodeAbiParameters(FROZEN_NOTES_REFUND_ABI_ITEM.inputs, [callArgs]).slice(2)) as Hex;

  const subsidyContext: RewardContext = {
    operationSelector: FROZEN_NOTES_REFUND_SELECTOR,
    epochNumber: await ctx.portal.getFreezeEpochNumber(),
    checkpointNumber: await ctx.portal.getFreezeCheckpointNumber(),
    messageLeafIndex: 0n,
    tip: args.processorTip,
  };

  return { processData, subsidyContext };
}

/**
 * Build a `Pool.processWithdrawals` request for a single `refundFrozenDeposit` operation against
 * the already-frozen portal. `archiveRoot` defaults to `portal.getFreezeArchive()`.
 */
export async function buildProcessRefundFrozenDepositRequest(
  ctx: L1SubmitContext,
  args: {
    archiveRoot?: Fr;
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    messageSecret: Fr;
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    messageKey: Fr;
    messageLeafIndex: bigint;
  },
): Promise<ProcessWithdrawalRequest> {
  const archiveRoot = args.archiveRoot ?? (await ctx.portal.getFreezeArchive());
  const archive = await resolveArchive(ctx.node, archiveRoot);
  const { proof, finalization } = await buildFrozenDepositRefundProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    contract: ctx.contract,
    archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    messageSecret: args.messageSecret,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterTaggingSecretKey: args.l2RecipientMasterTaggingSecretKey,
    messageKey: args.messageKey,
    messageLeafIndex: args.messageLeafIndex,
  });

  const callArgs = {
    recipient: args.l1Recipient.toString() as Hex,
    amount: args.amount,
    processorTip: args.processorTip,
    siloedNullifier: finalization.siloedNullifier.toString() as Hex,
    proof: `0x${proof.toString('hex')}` as Hex,
    teeSignature: finalization.signature.toString() as Hex,
  };
  const processData = (FROZEN_DEPOSIT_REFUND_SELECTOR +
    encodeAbiParameters(FROZEN_DEPOSIT_REFUND_ABI_ITEM.inputs, [callArgs]).slice(2)) as Hex;

  const subsidyContext: RewardContext = {
    operationSelector: FROZEN_DEPOSIT_REFUND_SELECTOR,
    epochNumber: await ctx.portal.getFreezeEpochNumber(),
    checkpointNumber: await ctx.portal.getFreezeCheckpointNumber(),
    messageLeafIndex: 0n,
    tip: args.processorTip,
  };

  return { processData, subsidyContext };
}

/**
 * Build a `Pool.processWithdrawals` request for a single `refundUnprocessedDeposit` operation
 * against the already-frozen portal. `archiveRoot` defaults to `portal.getFreezeArchive()`.
 */
export async function buildProcessRefundUnprocessedDepositRequest(
  ctx: L1SubmitContext,
  args: {
    archiveRoot?: Fr;
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    messageSecret: Fr;
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    messageLeafIndex: bigint;
    inboxSiblingPath: Fr[];
  },
): Promise<ProcessWithdrawalRequest> {
  const archiveRoot = args.archiveRoot ?? (await ctx.portal.getFreezeArchive());
  const frozenArchive = await resolveArchive(ctx.node, archiveRoot);
  const { proof, finalization } = await buildUnprocessedDepositRefundProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    l2Token: ctx.contract,
    frozenArchive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    messageSecret: args.messageSecret,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterTaggingSecretKey: args.l2RecipientMasterTaggingSecretKey,
    messageLeafIndex: args.messageLeafIndex,
  });

  const callArgs = {
    recipient: args.l1Recipient.toString() as Hex,
    amount: args.amount,
    processorTip: args.processorTip,
    siloedNullifier: finalization.siloedNullifier.toString() as Hex,
    messageHash: finalization.messageHash.toString() as Hex,
    messageLeafIndex: args.messageLeafIndex,
    inboxSiblingPath: args.inboxSiblingPath.map(s => s.toString() as Hex),
    proof: `0x${proof.toString('hex')}` as Hex,
    teeSignature: finalization.signature.toString() as Hex,
  };
  const processData = (UNPROCESSED_DEPOSIT_REFUND_SELECTOR +
    encodeAbiParameters(UNPROCESSED_DEPOSIT_REFUND_ABI_ITEM.inputs, [callArgs]).slice(2)) as Hex;

  const subsidyContext: RewardContext = {
    operationSelector: UNPROCESSED_DEPOSIT_REFUND_SELECTOR,
    epochNumber: await ctx.portal.getFreezeEpochNumber(),
    checkpointNumber: await ctx.portal.getFreezeCheckpointNumber(),
    messageLeafIndex: args.messageLeafIndex,
    tip: args.processorTip,
  };

  return { processData, subsidyContext };
}
