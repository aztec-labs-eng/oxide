import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { BlockHash } from '@aztec/stdlib/block';
import { computeL2ToL1MembershipWitnessFromMessagesInEpoch } from '@aztec/stdlib/messaging';
import type { TxHash, TxReceipt } from '@aztec/stdlib/tx';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import { extractMetadata } from '@oxide/oxide-lib/da_extractors.js';
import { computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';
import type {
  K1NoteSignature,
  SignTokenOperationOutput,
  TokenOperation,
  WithdrawalFinalizationOutput,
} from '@oxide/oxide-lib/types.js';

import { type ArchiveRef, checkpointContainsBlock } from '../archive_ref.js';
import { PermanentError } from '../errors.js';
import { produceArchivedTxEffectsHints } from '../produce_tx_effects_hints.js';
import { fetchPublishedWithdrawals } from '../published_withdrawal.js';
import { fetchSignerApprovalWitness } from '../signer_approval.js';
import type { L1SubmitContext } from '../types.js';

/** Burn-side artifacts a caller keeps from its own `submit`, letting it finalize without re-reading the burn tx. */
export interface WithdrawInitiation {
  receipt: TxReceipt;
  tokenOperation: TokenOperation;
  signOutput: SignTokenOperationOutput;
}

/** What a withdrawal finalisation needs, however it was sourced. */
export interface WithdrawalInputs {
  txHash: TxHash;
  anchorBlockHash: BlockHash;
  withdrawalSignature: K1NoteSignature;
  l1Recipient: EthAddress;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  randomness: Fr;
}

/** Pull the inputs for the withdrawal at `withdrawalIndex` out of a burn the caller performed itself. */
export async function fromInitiation(
  initiation: WithdrawInitiation,
  withdrawalIndex: number,
): Promise<WithdrawalInputs> {
  const withdrawal = initiation.tokenOperation.withdrawals[withdrawalIndex];
  if (!withdrawal) {
    throw new PermanentError(
      `withdrawalIndex ${withdrawalIndex} out of range (operation has ${initiation.tokenOperation.withdrawals.length} withdrawals)`,
    );
  }
  const withdrawalSignature = initiation.signOutput.withdrawalSignatures[withdrawalIndex];
  if (!withdrawalSignature) {
    throw new PermanentError(`No withdrawal signature at index ${withdrawalIndex}`);
  }
  return {
    txHash: initiation.receipt.txHash,
    anchorBlockHash: await initiation.tokenOperation.anchorBlockHeader.hash(),
    withdrawalSignature,
    l1Recipient: withdrawal.l1Recipient,
    amount: withdrawal.amount,
    processorTip: withdrawal.processorTip,
    proverTip: withdrawal.proverTip,
    randomness: withdrawal.randomness,
  };
}

/** Pull the normalized inputs out of the published-withdrawal log at `withdrawalIndex` on the burn tx. */
export async function fromPublished(
  node: AztecNode,
  txHash: TxHash,
  withdrawalIndex: number,
  l2Portal: AztecAddress,
): Promise<WithdrawalInputs> {
  const { withdrawals, anchorBlockHash } = await fetchPublishedWithdrawals(node, txHash, l2Portal);
  const entry = withdrawals[withdrawalIndex];
  if (!entry) {
    throw new PermanentError(
      `withdrawalIndex ${withdrawalIndex} out of range (tx ${txHash} has ${withdrawals.length} published withdrawals)`,
    );
  }
  return {
    txHash,
    anchorBlockHash,
    withdrawalSignature: entry.signature,
    l1Recipient: entry.l1Recipient,
    amount: entry.amount,
    processorTip: entry.processorTip,
    proverTip: entry.proverTip,
    randomness: entry.randomness,
  };
}

/**
 * Compute the L2 -> L1 outbox membership witness for a withdraw burn. The burn's epoch must already be proven on
 * L1, otherwise the rollup's outbox has nothing to build the witness from.
 */
export async function computeWithdrawalWitness(
  portal: OxidePortalContract,
  args: {
    node: AztecNode;
    l2Token: AztecAddress;
    txHash: TxHash;
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    proverTip: bigint;
    randomness: Fr;
    /** Index of the withdraw message within the burn tx's L2-to-L1 messages; disambiguates duplicates. */
    messageIndexInTx?: number;
  },
) {
  const portalContext = {
    l2Portal: args.l2Token,
    l1Portal: portal.address,
    rollupVersion: await portal.getRollupVersion(),
    l1ChainId: portal.getChainId(),
  };
  const expectedMessageHash = computeWithdrawMessageHash(portalContext, {
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    proverTip: args.proverTip,
    randomness: args.randomness,
  });
  // The node resolves the smallest partial-proof root covering the tx's checkpoint, and the matching
  // `numCheckpointsInEpoch`.
  const witness = await args.node.getL2ToL1MembershipWitness(args.txHash, expectedMessageHash, args.messageIndexInTx);
  if (!witness) {
    throw new Error(
      'L2 -> L1 membership witness not available — ensure the checkpoint containing the tx is proven before calling withdraw',
    );
  }
  return {
    epochNumber: witness.epochNumber,
    // Partial-proof depth of the root this witness was built against; the Outbox needs it to read
    // the matching root slot.
    numCheckpointsInEpoch: BigInt(witness.numCheckpointsInEpoch),
    leafIndex: witness.leafIndex,
    siblingPath: witness.siblingPath.toFields(),
  };
}

/**
 * Compute the outbox membership path a prover claim needs, built over the epoch tree truncated to exactly
 * `claimProofLength` checkpoints (dropped checkpoints re-padded with zeros). The Pool verifies the claim's `path`
 * against the root the claimed proof inserted, so building at the claimed depth is what makes the path match.
 */
export async function computeProverClaimWitness(
  portal: OxidePortalContract,
  args: {
    node: AztecNode;
    l2Token: AztecAddress;
    txHash: TxHash;
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    proverTip: bigint;
    randomness: Fr;
    claimProofLength: bigint;
    /** Index of the withdraw message within the burn tx's L2-to-L1 messages; disambiguates duplicates. */
    messageIndexInTx?: number;
  },
) {
  const portalContext = {
    l2Portal: args.l2Token,
    l1Portal: portal.address,
    rollupVersion: await portal.getRollupVersion(),
    l1ChainId: portal.getChainId(),
  };
  const messageHash = computeWithdrawMessageHash(portalContext, {
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    proverTip: args.proverTip,
    randomness: args.randomness,
  });

  const { epochNumber, blockNumber, txIndexInBlock } = await args.node.getTxReceipt(args.txHash);
  if (epochNumber === undefined || blockNumber === undefined || txIndexInBlock === undefined) {
    throw new Error(`Burn tx ${args.txHash} is not yet included in a block; cannot build the prover claim witness.`);
  }
  // The whole epoch's messages are needed to rebuild the tree at exactly `claimProofLength` checkpoints;
  // `getL2ToL1MembershipWitness` only resolves the smallest-covering root, which won't match a deeper claim.
  const [messagesInEpoch, checkpointsData] = await Promise.all([
    args.node.getL2ToL1Messages(epochNumber),
    args.node.getCheckpointsData({ epoch: epochNumber }),
  ]);
  if (messagesInEpoch.length === 0) {
    throw new Error(`Epoch ${epochNumber} has no L2 -> L1 messages; cannot build the prover claim witness.`);
  }
  const checkpointIndex = checkpointsData.findIndex(c => checkpointContainsBlock(c, blockNumber));
  if (checkpointIndex === -1) {
    throw new Error(`Burn block ${blockNumber} not found in any checkpoint of epoch ${epochNumber}.`);
  }
  const checkpoint = checkpointsData[checkpointIndex]!;
  const blockIndex = blockNumber - checkpoint.startBlock;
  const txIndex = txIndexInBlock;

  const claimCount = Number(args.claimProofLength);
  if (checkpointIndex >= claimCount) {
    // Both the freeze checkpoint and the burn's checkpoint are immutable, so this can never become valid.
    throw new PermanentError(
      `Burn block ${blockNumber} is in checkpoint ${checkpoint.checkpointNumber}, past the claimed proof's ` +
        `${claimCount}-checkpoint prefix; the claim's proof does not cover it.`,
    );
  }
  const witness = computeL2ToL1MembershipWitnessFromMessagesInEpoch(
    messagesInEpoch.slice(0, claimCount),
    messageHash,
    checkpointIndex,
    blockIndex,
    txIndex,
    args.messageIndexInTx,
  );

  return {
    epochNumber,
    // The message's own checkpoint (where the burn landed).
    checkpointNumber: checkpoint.checkpointNumber,
    leafIndex: witness.leafIndex,
    path: witness.siblingPath.toFields(),
  };
}

/**
 * Build the anchor + ancestry-effects witness the TEE needs to sign the withdrawal finalisation, then sign it. The
 * TEE's message hash is cross-checked against the L2 -> L1 message hash an L1 verifier recomputes, so inconsistent
 * inputs fail here rather than on-chain.
 */
export async function signWithdrawFinalization(
  { portal, node, signer, l2Token }: L1SubmitContext,
  args: {
    txHash: TxHash;
    /** Hash of the burn-side anchor block (operation anchor). */
    anchorBlockHash: BlockHash;
    withdrawalSignature: K1NoteSignature;
    archive: ArchiveRef;
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    proverTip: bigint;
    randomness: Fr;
  },
): Promise<WithdrawalFinalizationOutput> {
  const anchorBlockHashMembershipWitness = await node.getBlockHashMembershipWitness(
    args.archive.witnessReferenceBlockNumber,
    args.anchorBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(`Operation anchor block ${args.anchorBlockHash} is not in archive ${args.archive.root}`);
  }

  const hints = await produceArchivedTxEffectsHints(node, args.txHash, args.archive);

  // The burn tx's block header in `hints` is authenticated against `archive.root` on the TEE side, so its public
  // data tree root is safe to anchor the signer approval witness at.
  const burnEffect = await node.getTxEffect(args.txHash);
  if (!burnEffect) {
    throw new Error(`Burn tx effect not found for hash ${args.txHash}`);
  }
  const creationMetadata = await extractMetadata(burnEffect.data, l2Token);
  const signerApprovalWitness = await fetchSignerApprovalWitness(
    node,
    l2Token,
    creationMetadata.publicKey(),
    await hints.txEffectsHints.txBlockHeader.hash(),
  );

  const finalization = await signer.signWithdrawalFinalization({
    archiveRoot: args.archive.root,
    hints,
    signature: args.withdrawalSignature,
    withdrawal: {
      l1Recipient: args.l1Recipient,
      amount: args.amount,
      processorTip: args.processorTip,
      proverTip: args.proverTip,
      randomness: args.randomness,
    },
    anchorBlockHashMembershipWitness,
    signerApprovalWitness,
  });

  const portalContext = {
    l2Portal: l2Token,
    l1Portal: portal.address,
    rollupVersion: await portal.getRollupVersion(),
    l1ChainId: portal.getChainId(),
  };
  const expectedMessageHash = computeWithdrawMessageHash(portalContext, {
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    proverTip: args.proverTip,
    randomness: args.randomness,
  });
  if (!finalization.messageHash.equals(expectedMessageHash)) {
    throw new PermanentError('Finalization message hash does not match expected L2→L1 message hash.');
  }
  return finalization;
}
