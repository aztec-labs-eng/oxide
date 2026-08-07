import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { BlockHash } from '@aztec/stdlib/block';
import { computeL2ToL1MembershipWitnessFromMessagesInEpoch } from '@aztec/stdlib/messaging';
import type { TxHash, TxReceipt } from '@aztec/stdlib/tx';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import {
  extractMetadata,
  extractRequiredNullifiers,
  extractTeeNotes,
  extractWithdrawalMessageHashes,
} from '@oxide/oxide-lib/da_extractors.js';
import { buildWithdrawalOperationDigest } from '@oxide/oxide-lib/digest.js';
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
import { verifyK1NoteSignature, verifySignerApprovalWitness } from '../withdrawal_verification.js';

/**
 * Output of an L2 burn: the receipt, the signed `TokenOperation`, and the TEE sign output (whose
 * `withdrawalSignatures[0]` the L1 finalize signs over). Passed to the direct-submit wrappers when
 * the caller still has these artifacts on hand from the burn-side process. A third-party finalizer
 * with only the burn tx hash should use the `*Published` variants instead.
 */
export interface WithdrawInitiation {
  receipt: TxReceipt;
  tokenOperation: TokenOperation;
  signOutput: SignTokenOperationOutput;
}

/**
 * Normalized input shape consumed by {@link computeWithdrawalWitness} / {@link signWithdrawFinalization}.
 * The fields a withdrawal finalisation needs regardless of whether they came from the in-memory
 * {@link WithdrawInitiation} or the on-chain published-withdrawal log.
 */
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

/** Pull the normalized inputs from `initiation.tokenOperation.withdrawals[withdrawalIndex]` and
 *  the matching withdrawal signature at the same index. */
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
 * Compute the L2 -> L1 outbox membership witness for a finalised withdraw burn. One-shot —
 * caller must have already ensured the epoch containing the burn message is proven (the witness
 * is only available after the burn's epoch lands in the rollup's outbox).
 */
export async function computeWithdrawalWitness(
  portal: OxidePortalContract,
  args: {
    node: AztecNode;
    l2Token: AztecAddress;
    /** Hash of the L2 transaction initiating the withdraw. */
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
  // The node builds the witness server-side from its own Outbox, resolving the smallest partial-proof root that
  // covers the tx's checkpoint and the matching `numCheckpointsInEpoch`. `messageIndexInTx` disambiguates a
  // message hash that appears more than once in the tx.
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
 * Compute the outbox membership path a prover claim needs: the burn message proven under the root
 * the claimed proof inserted, built over the epoch tree truncated to exactly `claimProofLength`
 * checkpoints (dropped checkpoints re-padded with zeros). The Pool verifies the claim's `path`
 * against that same root, so building at the claimed depth guarantees the path matches the proof's
 * root slot. Returns the message's own epoch/checkpoint/leaf coordinates.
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
  // Locate the burn in the epoch tree from its block number alone: the checkpoint whose block range covers it
  // gives the checkpoint index, and the offset from that checkpoint's first block gives the block index.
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
 * Build the anchor + ancestry-effects witness the TEE needs to sign the withdrawal finalisation,
 * then sign it. After signing, verifies the TEE's message hash matches what an L1 verifier will
 * recompute from `(l2Token, portal, l1Recipient, amount)` — a mismatch means the inputs were
 * inconsistent and the on-chain call would revert.
 */
export async function signWithdrawFinalization(
  { portal, node, signer, l2Token }: L1SubmitContext,
  args: {
    /** Hash of the L2 burn tx; used to look up ancestry-effects hints. */
    txHash: TxHash;
    /** Hash of the burn-side anchor block (operation anchor). */
    anchorBlockHash: BlockHash;
    /** TEE withdrawal signature. */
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

  // The burn tx's block (hints.txEffectsHints.txBlockHeader) is already authenticated against
  // archive.root by verifyAndDecodeArchivedTxEffects, so the TEE uses its public data tree
  // root directly.
  const burnEffect = await node.getTxEffect(args.txHash);
  if (!burnEffect) {
    throw new Error(`Burn tx effect not found for hash ${args.txHash}`);
  }
  const creationMetadata = await extractMetadata(burnEffect.data, l2Token);
  const publicKey = creationMetadata.publicKey();
  const signerApprovalWitness = await fetchSignerApprovalWitness(
    node,
    l2Token,
    publicKey,
    await hints.txEffectsHints.txBlockHeader.hash(),
  );

  const portalContext = {
    l2Portal: l2Token,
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

  // Pre-flight the two checks the enclave runs before it signs, so an unsignable withdrawal (e.g. a poison log
  // whose signature was never produced by the TEE) fails here with a PermanentError instead of costing a TEE
  // round-trip. See `withdrawal_verification.ts` for the invariants and their enclave counterparts.
  await verifySignerApprovalWitness({
    tokenAddress: l2Token,
    publicKey,
    witness: signerApprovalWitness,
    publicDataTreeRoot: hints.txEffectsHints.txBlockHeader.state.partial.publicDataTree.root,
  });
  const digest = await buildWithdrawalOperationDigest({
    anchorBlockHash: creationMetadata.anchorBlockHash,
    tokenAddress: l2Token,
    requiredNullifiers: await extractRequiredNullifiers(burnEffect.data, l2Token),
    siloedNoteHashes: await extractTeeNotes(burnEffect.data, l2Token),
    withdrawalMessageHashes: await extractWithdrawalMessageHashes(burnEffect.data, l2Token),
    messageHash,
  });
  if (!verifyK1NoteSignature(args.withdrawalSignature, digest, publicKey)) {
    throw new PermanentError('Withdrawal signature does not verify against the approved TEE pubkey.');
  }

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

  if (!finalization.messageHash.equals(messageHash)) {
    throw new PermanentError('Finalization message hash does not match expected L2→L1 message hash.');
  }
  return finalization;
}
