import { Fr } from '@aztec/aztec.js/fields';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import type { TxHash } from '@aztec/stdlib/tx';

import type { ProverClaim, RewardContext } from '@oxide/l1-contracts/pool.js';
import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import type { WithdrawalRecord } from '@oxide/oxide-lib/types.js';

import { type Hex, encodeAbiParameters } from 'viem';

import { resolveArchive } from '../archive_ref.js';
import { WITHDRAW_SELECTOR } from '../selectors.js';
import type { L1SubmitContext } from '../types.js';
import { computeProverClaimWitness, signWithdrawFinalization } from '../utils/withdrawal.js';
import { fetchAnchorBlockHash } from '../withdrawal_record.js';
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

/** Build a `Pool.processProverClaims` request for one withdrawal of `txHash`'s burn tx. `archiveRoot` anchors
 *  the TEE finalization signature — any proven checkpoint whose archive covers the burn. `proofLength` is
 *  the shortest proof that proves the checkpoint containing the burn tx. */
export async function buildProverClaim(
  ctx: L1SubmitContext,
  args: {
    txHash: TxHash;
    archiveRoot: Fr;
    withdrawal: WithdrawalRecord;
    proofLength: bigint;
  },
): Promise<ProverClaim> {
  const { txHash, withdrawal } = args;
  const archive = await resolveArchive(ctx.chain, args.archiveRoot);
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
    txHash,
    anchorBlockHash: await fetchAnchorBlockHash(ctx.chain, txHash, ctx.l2Token),
    withdrawalSignature: withdrawal.signature,
    archive,
    messageHash,
  });

  const policyData = encodeProverClaimPolicyData(
    withdrawal.l1Recipient,
    withdrawal.amount - withdrawal.processorTip - withdrawal.proverTip,
  );

  const witness = await computeProverClaimWitness({
    chain: ctx.chain,
    txHash,
    messageHash,
    claimProofLength: args.proofLength,
  });

  const claimData = encodeProverClaimData({
    l1Recipient: withdrawal.l1Recipient,
    amount: withdrawal.amount,
    processorTip: withdrawal.processorTip,
    proverTip: withdrawal.proverTip,
    randomness: withdrawal.randomness,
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
    tip: withdrawal.proverTip,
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
