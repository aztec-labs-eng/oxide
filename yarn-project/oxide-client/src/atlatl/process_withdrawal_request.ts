import type { Fr } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { TxHash } from '@aztec/stdlib/tx';

import { OxidePortalAbi } from '@oxide/l1-contracts';
import type { ProcessWithdrawalRequest, RewardContext } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeAbiParameters, getAbiItem } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import { REFUND_WITHDRAWAL_SELECTOR, WITHDRAW_SELECTOR } from '../selectors.js';
import type { L1SubmitContext } from '../types.js';
import {
  computeFrozenWithdrawalWitness,
  computeWithdrawalWitness,
  fromPublished,
  signWithdrawFinalization,
} from '../utils/withdrawal.js';
import { encodeWithdrawPolicyData } from './policy_data.js';

const WITHDRAW_ABI_ITEM = getAbiItem({ abi: OxidePortalAbi, name: 'withdraw' });
const REFUND_WITHDRAWAL_ABI_ITEM = getAbiItem({ abi: OxidePortalAbi, name: 'refundWithdrawal' });

/** Build a `Pool.processWithdrawals` request for a single withdrawal published in `txHash`'s
 *  burn tx. `archiveRoot` must point at a proven L1 checkpoint that includes the burn block.
 *  `withdrawalIndex` selects which entry in the burn tx's published-withdrawal log to finalise. */
export async function buildProcessWithdrawalRequest(
  ctx: L1SubmitContext,
  args: { txHash: TxHash; archiveRoot: Fr; withdrawalIndex: number; messageIndexInTx?: number },
): Promise<ProcessWithdrawalRequest> {
  const inputs = await fromPublished(ctx.node, args.txHash, args.withdrawalIndex, ctx.l2Token);
  const archive = await resolveArchive(ctx.node, args.archiveRoot);
  const witness = await computeWithdrawalWitness(ctx.portal, {
    node: ctx.node,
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

  const processData = encodeWithdrawProcessData({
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

  const subsidyContext: RewardContext = {
    operationSelector: WITHDRAW_SELECTOR,
    epochNumber: witness.epochNumber,
    checkpointNumber: archive.checkpointNumber,
    messageLeafIndex: witness.leafIndex,
    pathLength: BigInt(witness.siblingPath.length),
    tip: inputs.processorTip,
    policyData: encodeWithdrawPolicyData(inputs.l1Recipient, inputs.amount - inputs.processorTip - inputs.proverTip),
  };

  return { processData, subsidyContext };
}

function encodeWithdrawProcessData(args: {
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
}): Hex {
  const callArgs = {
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
  return (WITHDRAW_SELECTOR + encodeAbiParameters(WITHDRAW_ABI_ITEM.inputs, [callArgs]).slice(2)) as Hex;
}

/** Build a `Pool.processWithdrawals` request for the refund branch — used after the Portal has
 *  been frozen. */
export async function buildProcessRefundWithdrawalRequest(
  ctx: L1SubmitContext,
  args: { txHash: TxHash; archiveRoot: Fr; withdrawalIndex: number; messageIndexInTx?: number },
): Promise<ProcessWithdrawalRequest> {
  const inputs = await fromPublished(ctx.node, args.txHash, args.withdrawalIndex, ctx.l2Token);
  const archive = await resolveArchive(ctx.node, args.archiveRoot);
  const witness = await computeFrozenWithdrawalWitness(ctx.portal, {
    node: ctx.node,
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

  const currentPath = witness.currentPath.map(p => p.toString() as Hex);
  const frozenPath = witness.frozenPath.map(p => p.toString() as Hex);

  const processData = encodeRefundWithdrawalProcessData({
    l1Recipient: inputs.l1Recipient,
    amount: inputs.amount,
    processorTip: inputs.processorTip,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
    epochNumber: BigInt(witness.epochNumber),
    numCheckpointsInEpoch: witness.numCheckpointsInEpoch,
    leafIndex: witness.leafIndex,
    currentPath,
    frozenPath,
    withdrawalId: finalization.withdrawalId.toString() as Hex,
    teeSignature: finalization.signature.toString() as Hex,
  });

  // The Pool stamps the freeze checkpoint into the Portal-returned context for refund operations,
  // not the burn-block checkpoint — mirror that here so `_assertContextsMatch` succeeds.
  const subsidyContext: RewardContext = {
    operationSelector: REFUND_WITHDRAWAL_SELECTOR,
    epochNumber: witness.epochNumber,
    checkpointNumber: archive.checkpointNumber,
    messageLeafIndex: witness.leafIndex,
    pathLength: BigInt(currentPath.length),
    tip: inputs.processorTip,
    policyData: encodeWithdrawPolicyData(inputs.l1Recipient, inputs.amount - inputs.processorTip - inputs.proverTip),
  };

  return { processData, subsidyContext };
}

function encodeRefundWithdrawalProcessData(args: {
  l1Recipient: EthAddress;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  randomness: Fr;
  epochNumber: bigint;
  numCheckpointsInEpoch: bigint;
  leafIndex: bigint;
  currentPath: Hex[];
  frozenPath: Hex[];
  withdrawalId: Hex;
  teeSignature: Hex;
}): Hex {
  const callArgs = {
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
    currentPath: args.currentPath,
    frozenPath: args.frozenPath,
    withdrawalId: args.withdrawalId,
    teeSignature: args.teeSignature,
  };
  return (REFUND_WITHDRAWAL_SELECTOR +
    encodeAbiParameters(REFUND_WITHDRAWAL_ABI_ITEM.inputs, [callArgs]).slice(2)) as Hex;
}
