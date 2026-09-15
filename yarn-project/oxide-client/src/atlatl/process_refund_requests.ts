import type { AztecAddress, CompleteAddress } from '@aztec/aztec.js/addresses';
import type { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { OxidePortalAbi } from '@oxide/l1-contracts/artifacts.js';
import type { ProcessWithdrawalRequest, RewardContext } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeAbiParameters, getAbiItem } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import { buildFrozenDepositRefundProof } from '../frozen_deposit.js';
import { buildFrozenNotesRefundProof } from '../frozen_notes.js';
import {
  REFUND_FROZEN_DEPOSIT_SELECTOR,
  REFUND_FROZEN_NOTES_SELECTOR,
  REFUND_UNPROCESSED_DEPOSIT_SELECTOR,
} from '../selectors.js';
import type { NullificationEffectData, SpendMetadataResolver } from '../token_operations_collector.js';
import type { L1SubmitContext } from '../types.js';
import { buildUnprocessedDepositRefundProof } from '../unprocessed_deposit.js';
import { encodeRefundFrozenNotesPolicyData, encodeWithdrawPolicyData } from './policy_data.js';

const FROZEN_NOTES_REFUND_ABI_ITEM = getAbiItem({ abi: OxidePortalAbi, name: 'refundFrozenNotes' });
const FROZEN_DEPOSIT_REFUND_ABI_ITEM = getAbiItem({ abi: OxidePortalAbi, name: 'refundFrozenDeposit' });
const UNPROCESSED_DEPOSIT_REFUND_ABI_ITEM = getAbiItem({ abi: OxidePortalAbi, name: 'refundUnprocessedDeposit' });

export async function buildProcessRefundFrozenNotesRequest(
  ctx: L1SubmitContext,
  args: {
    l1Recipient: EthAddress;
    notesToRefund: NullificationEffectData[];
    /**
     * User-funded tip deducted from the refund amount. Subsidies do not guarantee zero-tip relaying.
     * The tip plus the available subsidy must cover the relayer's gas budget at submission time.
     * There is no fixed minimum tip. Direct L1 refunds can use zero tips; the sender pays L1 gas.
     */
    processorTip: bigint;
    resolveSpendMetadata: SpendMetadataResolver;
  },
): Promise<ProcessWithdrawalRequest> {
  const archiveRoot = await ctx.portal.getFreezeArchive();
  const archive = await resolveArchive(ctx.chain, archiveRoot);
  const { proof, finalization } = await buildFrozenNotesRefundProof(ctx.portal, {
    chain: ctx.chain,
    signer: ctx.signer,
    l2Token: ctx.l2Token,
    archive,
    l1Recipient: args.l1Recipient,
    processorTip: args.processorTip,
    notes: args.notesToRefund,
    resolveSpendMetadata: args.resolveSpendMetadata,
  });
  const amount = args.notesToRefund.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);

  const callArgs = {
    recipient: args.l1Recipient.toString() as Hex,
    amount,
    processorTip: args.processorTip,
    nullifiers: finalization.nullifiers.map(n => n.toString() as Hex),
    proof: `0x${proof.toString('hex')}` as Hex,
    teeSignature: finalization.signature.toString() as Hex,
  };
  const processData = (REFUND_FROZEN_NOTES_SELECTOR +
    encodeAbiParameters(FROZEN_NOTES_REFUND_ABI_ITEM.inputs, [callArgs]).slice(2)) as Hex;

  const subsidyContext: RewardContext = {
    operationSelector: REFUND_FROZEN_NOTES_SELECTOR,
    epochNumber: await ctx.portal.getFreezeEpochNumber(),
    messageLeafIndex: 0n,
    pathLength: 0n,
    tip: args.processorTip,
    policyData: encodeRefundFrozenNotesPolicyData(
      args.l1Recipient,
      amount - args.processorTip,
      finalization.nullifiers.length,
    ),
  };

  return { processData, subsidyContext };
}

/**
 * Build a `Pool.processWithdrawals` request for a single `refundFrozenDeposit` operation against
 * the already-frozen portal.
 */
export async function buildProcessRefundFrozenDepositRequest(
  ctx: L1SubmitContext,
  args: {
    l1Recipient: EthAddress;
    amount: bigint;
    /**
     * User-funded tip deducted from the refund amount. Subsidies do not guarantee zero-tip relaying.
     * The tip plus the available subsidy must cover the relayer's gas budget at submission time.
     * There is no fixed minimum tip. Direct L1 refunds can use zero tips; the sender pays L1 gas.
     */
    processorTip: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterFallbackSecretKey: GrumpkinScalar;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageKey: Fr;
    messageLeafIndex: bigint;
  },
): Promise<ProcessWithdrawalRequest> {
  const archiveRoot = await ctx.portal.getFreezeArchive();
  const archive = await resolveArchive(ctx.chain, archiveRoot);
  const { proof, finalization } = await buildFrozenDepositRefundProof(ctx.portal, {
    chain: ctx.chain,
    signer: ctx.signer,
    l2Token: ctx.l2Token,
    archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterFallbackSecretKey: args.l2RecipientMasterFallbackSecretKey,
    l2RecipientMasterNullifierHidingKey: args.l2RecipientMasterNullifierHidingKey,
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
  const processData = (REFUND_FROZEN_DEPOSIT_SELECTOR +
    encodeAbiParameters(FROZEN_DEPOSIT_REFUND_ABI_ITEM.inputs, [callArgs]).slice(2)) as Hex;

  const subsidyContext: RewardContext = {
    operationSelector: REFUND_FROZEN_DEPOSIT_SELECTOR,
    epochNumber: await ctx.portal.getFreezeEpochNumber(),
    messageLeafIndex: 0n,
    pathLength: 0n,
    tip: args.processorTip,
    policyData: encodeWithdrawPolicyData(args.l1Recipient, args.amount - args.processorTip),
  };

  return { processData, subsidyContext };
}

/**
 * Build a `Pool.processWithdrawals` request for a single `refundUnprocessedDeposit` operation
 * against the already-frozen portal.
 */
export async function buildProcessRefundUnprocessedDepositRequest(
  ctx: L1SubmitContext,
  args: {
    l1Recipient: EthAddress;
    amount: bigint;
    /**
     * User-funded tip deducted from the refund amount. Subsidies do not guarantee zero-tip relaying.
     * The tip plus the available subsidy must cover the relayer's gas budget at submission time.
     * There is no fixed minimum tip. Direct L1 refunds can use zero tips; the sender pays L1 gas.
     */
    processorTip: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterFallbackSecretKey: GrumpkinScalar;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageLeafIndex: bigint;
    inboxSiblingPath: Fr[];
  },
): Promise<ProcessWithdrawalRequest> {
  const archiveRoot = await ctx.portal.getFreezeArchive();
  const frozenArchive = await resolveArchive(ctx.chain, archiveRoot);
  const { proof, finalization } = await buildUnprocessedDepositRefundProof(ctx.portal, {
    chain: ctx.chain,
    signer: ctx.signer,
    l2Token: ctx.l2Token,
    frozenArchive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterFallbackSecretKey: args.l2RecipientMasterFallbackSecretKey,
    l2RecipientMasterNullifierHidingKey: args.l2RecipientMasterNullifierHidingKey,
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
  const processData = (REFUND_UNPROCESSED_DEPOSIT_SELECTOR +
    encodeAbiParameters(UNPROCESSED_DEPOSIT_REFUND_ABI_ITEM.inputs, [callArgs]).slice(2)) as Hex;

  const subsidyContext: RewardContext = {
    operationSelector: REFUND_UNPROCESSED_DEPOSIT_SELECTOR,
    epochNumber: await ctx.portal.getFreezeEpochNumber(),
    messageLeafIndex: args.messageLeafIndex,
    pathLength: BigInt(args.inboxSiblingPath.length),
    tip: args.processorTip,
    policyData: encodeWithdrawPolicyData(args.l1Recipient, args.amount - args.processorTip),
  };

  return { processData, subsidyContext };
}
