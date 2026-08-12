import type { Fr } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { TxHash } from '@aztec/stdlib/tx';

import type { ProverClaim, RewardContext } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeAbiParameters } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import { WITHDRAW_SELECTOR } from '../selectors.js';
import type { L1SubmitContext } from '../types.js';
import { computeProverClaimWitness, fromPublished, signWithdrawFinalization } from '../utils/withdrawal.js';
import { encodeProverClaimPolicyData } from './policy_data.js';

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

const PROVER_CLAIM_ARGS_ABI = [
  {
    name: 'args',
    type: 'tuple',
    components: [
      WITHDRAW_CONTENT_TUPLE,
      { name: 'checkpointNumber', type: 'uint256' },
      { name: 'withdrawalId', type: 'bytes32' },
      { name: 'teeSignature', type: 'bytes' },
    ],
  },
] as const;

/** Build a `Pool.processProverClaims` request for a single withdrawal published in `txHash`'s burn tx.
 *  `withdrawalIndex` selects which `publish_withdrawal` log entry to claim. `archiveRoot` anchors the
 *  TEE finalization signature — any proven checkpoint whose archive covers the burn. `proofLength` is
 *  the shortest proof that proves the checkpoint containing the burn tx. */
export async function buildProverClaim(
  ctx: L1SubmitContext,
  args: {
    txHash: TxHash;
    archiveRoot: Fr;
    withdrawalIndex: number;
    proofLength: bigint;
  },
): Promise<ProverClaim> {
  const inputs = await fromPublished(ctx.chain, args.txHash, args.withdrawalIndex, ctx.l2Token);
  const archive = await resolveArchive(ctx.chain, args.archiveRoot);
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

  const policyData = encodeProverClaimPolicyData(
    inputs.l1Recipient,
    inputs.amount - inputs.processorTip - inputs.proverTip,
  );

  const witness = await computeProverClaimWitness(ctx.portal, {
    chain: ctx.chain,
    l2Token: ctx.l2Token,
    txHash: inputs.txHash,
    l1Recipient: inputs.l1Recipient,
    amount: inputs.amount,
    processorTip: inputs.processorTip,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
    claimProofLength: args.proofLength,
  });

  const claimData = encodeProverClaimData({
    l1Recipient: inputs.l1Recipient,
    amount: inputs.amount,
    processorTip: inputs.processorTip,
    proverTip: inputs.proverTip,
    randomness: inputs.randomness,
    checkpointNumber: BigInt(archive.checkpointNumber),
    withdrawalId: finalization.withdrawalId.toString() as Hex,
    teeSignature: finalization.signature.toString() as Hex,
  });
  const path = witness.path.map(p => p.toString() as Hex);
  const subsidyContext: RewardContext = {
    operationSelector: WITHDRAW_SELECTOR,
    epochNumber: witness.epochNumber,
    messageLeafIndex: witness.leafIndex,
    pathLength: BigInt(path.length),
    tip: inputs.proverTip,
    policyData,
  };
  return { claimData, path, proofLength: args.proofLength, checkpointNumber: witness.checkpointNumber, subsidyContext };
}

export function encodeProverClaimData(args: {
  l1Recipient: EthAddress;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  randomness: Fr;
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
    checkpointNumber: args.checkpointNumber,
    withdrawalId: args.withdrawalId,
    teeSignature: args.teeSignature,
  };
  return (WITHDRAW_SELECTOR + encodeAbiParameters(PROVER_CLAIM_ARGS_ABI, [argsTuple]).slice(2)) as Hex;
}
