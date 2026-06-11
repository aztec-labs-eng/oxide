import type { Fr } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { TxHash } from '@aztec/stdlib/tx';

import { TEEPortalAbi } from '@oxide/l1-contracts';
import type { ProverClaim, RewardContext } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeAbiParameters, getAbiItem, toFunctionSelector } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import type { L1SubmitContext } from '../types.js';
import { computeWithdrawalWitness, fromPublished, signWithdrawFinalization } from '../utils/withdrawal.js';

const WITHDRAW_ABI_ITEM = getAbiItem({ abi: TEEPortalAbi, name: 'withdraw' });
const WITHDRAW_OPERATION_SELECTOR = toFunctionSelector(WITHDRAW_ABI_ITEM);
const REFUND_WITHDRAWAL_ABI_ITEM = getAbiItem({ abi: TEEPortalAbi, name: 'refundWithdrawal' });
const REFUND_WITHDRAWAL_OPERATION_SELECTOR = toFunctionSelector(REFUND_WITHDRAWAL_ABI_ITEM);

const WITHDRAW_CONTENT_TUPLE = {
  name: 'content',
  type: 'tuple',
  components: [
    { name: 'recipient', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'processorTip', type: 'uint256' },
    { name: 'proverTip', type: 'uint256' },
    { name: 'randomness', type: 'uint256' },
  ],
} as const;

// `ProverClaimArgs` is the standalone-tuple shape `validateProverClaimContext` decodes when the
// claim selector is `withdraw`. The on-chain prover-claim path doesn't need the outbox sibling
// path here (the Pool carries it on the outer `ProverClaim.path` field) so the tuple omits it.
const PROVER_CLAIM_ARGS_ABI = [
  {
    name: 'args',
    type: 'tuple',
    components: [
      WITHDRAW_CONTENT_TUPLE,
      { name: 'epochNumber', type: 'uint256' },
      { name: 'leafIndex', type: 'uint256' },
      { name: 'checkpointNumber', type: 'uint256' },
      { name: 'withdrawalId', type: 'bytes32' },
      { name: 'teeSignature', type: 'bytes' },
    ],
  },
] as const;

// `ProverClaimRefundWithdrawalArgs` mirrors `ProverClaimArgs` plus `frozenPath`: the membership
// proof of the message under `epochOutHashAtFreezeTime` (the per-epoch out-hash the Portal
// snapshotted at freeze time). For messages that landed in their epoch before any post-freeze
// proofs, the live outbox root equals the frozen out-hash and `frozenPath` matches the live
// `siblingPath`; for freeze-epoch messages that landed under later checkpoints, the two paths
// diverge.
const PROVER_CLAIM_REFUND_WITHDRAWAL_ARGS_ABI = [
  {
    name: 'args',
    type: 'tuple',
    components: [
      WITHDRAW_CONTENT_TUPLE,
      { name: 'epochNumber', type: 'uint256' },
      { name: 'leafIndex', type: 'uint256' },
      { name: 'checkpointNumber', type: 'uint256' },
      { name: 'frozenPath', type: 'bytes32[]' },
      { name: 'withdrawalId', type: 'bytes32' },
      { name: 'teeSignature', type: 'bytes' },
    ],
  },
] as const;

/** Build a `Pool.processProverClaims` request for a single withdrawal published in `txHash`'s burn
 *  tx. The withdrawal must already be proven on L1 (so the outbox membership witness is
 *  available) and `archiveRoot` must point at a proven L1 checkpoint that includes the burn block.
 *  `withdrawalIndex` selects which entry in the burn tx's published-withdrawal log to claim.
 *  `prover` is the address whose proof submission the Pool's eligibility check looks up, and
 *  `proofLength` is the (1-indexed) sub-epoch proof length that prover submitted. Callers
 *  typically derive both by inspecting the rollup's L2ProofVerified events for the claim epoch. */
export async function buildProverClaim(
  ctx: L1SubmitContext,
  args: {
    txHash: TxHash;
    archiveRoot: Fr;
    withdrawalIndex: number;
    prover: EthAddress;
    proofLength: bigint;
  },
): Promise<ProverClaim> {
  const inputs = await fromPublished(ctx.node, args.txHash, args.withdrawalIndex);
  const archive = await resolveArchive(ctx.node, args.archiveRoot);
  const witness = await computeWithdrawalWitness(ctx.portal, {
    node: ctx.node,
    contract: ctx.contract,
    txHash: inputs.txHash,
    l1Recipient: inputs.l1Recipient,
    amount: inputs.amount,
    processorTip: inputs.processorTip,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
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

  const claimData = encodeProverClaimData({
    l1Recipient: inputs.l1Recipient,
    amount: inputs.amount,
    processorTip: inputs.processorTip,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
    epochNumber: BigInt(witness.epochNumber),
    leafIndex: witness.leafIndex,
    checkpointNumber: BigInt(archive.checkpointNumber),
    withdrawalId: finalization.withdrawalId.toString() as Hex,
    teeSignature: finalization.signature.toString() as Hex,
  });

  const subsidyContext: RewardContext = {
    operationSelector: WITHDRAW_OPERATION_SELECTOR,
    epochNumber: witness.epochNumber,
    checkpointNumber: archive.checkpointNumber,
    messageLeafIndex: witness.leafIndex,
    tip: inputs.proverTip,
  };

  return {
    claimData,
    path: witness.siblingPath.map(p => p.toString() as Hex),
    proofLength: args.proofLength,
    subsidyContext,
  };
}

function encodeProverClaimData(args: {
  l1Recipient: EthAddress;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  randomness: Fr;
  epochNumber: bigint;
  leafIndex: bigint;
  checkpointNumber: bigint;
  withdrawalId: Hex;
  teeSignature: Hex;
}): Hex {
  const argsTuple = {
    content: {
      recipient: args.l1Recipient.toString() as Hex,
      amount: args.amount,
      processorTip: args.processorTip,
      proverTip: args.proverTip,
      randomness: args.randomness.toBigInt(),
    },
    epochNumber: args.epochNumber,
    leafIndex: args.leafIndex,
    checkpointNumber: args.checkpointNumber,
    withdrawalId: args.withdrawalId,
    teeSignature: args.teeSignature,
  };
  return (WITHDRAW_OPERATION_SELECTOR + encodeAbiParameters(PROVER_CLAIM_ARGS_ABI, [argsTuple]).slice(2)) as Hex;
}

/** Build a `Pool.processProverClaims` request for a single frozen withdrawal — the
 *  `refundWithdrawal` branch of the Portal's `validateProverClaimContext` dispatch. Requires the
 *  Portal to be frozen and the claim's epoch to equal the freeze epoch. `archiveRoot` must be the
 *  freeze archive (typically `portal.getFreezeArchive()`), since the TEE signs the finalisation
 *  against that snapshot. `frozenPath` is the membership proof of the message under the per-epoch
 *  out-hash that was pinned at freeze time; pass the live outbox `siblingPath` when no further
 *  proofs landed between the burn and the freeze, otherwise pass the path against
 *  `epochOutHashAtFreezeTime`. */
export async function buildRefundProverClaim(
  ctx: L1SubmitContext,
  args: {
    txHash: TxHash;
    archiveRoot: Fr;
    withdrawalIndex: number;
    prover: EthAddress;
    proofLength: bigint;
    frozenPath?: Hex[];
  },
): Promise<ProverClaim> {
  const inputs = await fromPublished(ctx.node, args.txHash, args.withdrawalIndex);
  const archive = await resolveArchive(ctx.node, args.archiveRoot);
  const witness = await computeWithdrawalWitness(ctx.portal, {
    node: ctx.node,
    contract: ctx.contract,
    txHash: inputs.txHash,
    l1Recipient: inputs.l1Recipient,
    amount: inputs.amount,
    processorTip: inputs.processorTip,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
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

  const livePath = witness.siblingPath.map(p => p.toString() as Hex);
  const frozenPath = args.frozenPath ?? livePath;

  const claimData = encodeRefundProverClaimData({
    l1Recipient: inputs.l1Recipient,
    amount: inputs.amount,
    processorTip: inputs.processorTip,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
    epochNumber: BigInt(witness.epochNumber),
    leafIndex: witness.leafIndex,
    checkpointNumber: BigInt(archive.checkpointNumber),
    frozenPath,
    withdrawalId: finalization.withdrawalId.toString() as Hex,
    teeSignature: finalization.signature.toString() as Hex,
  });

  const subsidyContext: RewardContext = {
    operationSelector: REFUND_WITHDRAWAL_OPERATION_SELECTOR,
    epochNumber: witness.epochNumber,
    checkpointNumber: archive.checkpointNumber,
    messageLeafIndex: witness.leafIndex,
    tip: inputs.proverTip,
  };

  return {
    claimData,
    path: livePath,
    proofLength: args.proofLength,
    subsidyContext,
  };
}

function encodeRefundProverClaimData(args: {
  l1Recipient: EthAddress;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  randomness: Fr;
  epochNumber: bigint;
  leafIndex: bigint;
  checkpointNumber: bigint;
  frozenPath: Hex[];
  withdrawalId: Hex;
  teeSignature: Hex;
}): Hex {
  const argsTuple = {
    content: {
      recipient: args.l1Recipient.toString() as Hex,
      amount: args.amount,
      processorTip: args.processorTip,
      proverTip: args.proverTip,
      randomness: args.randomness.toBigInt(),
    },
    epochNumber: args.epochNumber,
    leafIndex: args.leafIndex,
    checkpointNumber: args.checkpointNumber,
    frozenPath: args.frozenPath,
    withdrawalId: args.withdrawalId,
    teeSignature: args.teeSignature,
  };
  return (REFUND_WITHDRAWAL_OPERATION_SELECTOR +
    encodeAbiParameters(PROVER_CLAIM_REFUND_WITHDRAWAL_ARGS_ABI, [argsTuple]).slice(2)) as Hex;
}
