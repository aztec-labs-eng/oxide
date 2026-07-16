import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { BlockHash } from '@aztec/stdlib/block';
import { computeL2ToL1MembershipWitnessFromMessagesInEpoch } from '@aztec/stdlib/messaging';
import type { TxHash, TxReceipt } from '@aztec/stdlib/tx';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import { computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';
import type {
  K1NoteSignature,
  SignTokenOperationOutput,
  TokenOperation,
  WithdrawalFinalizationOutput,
} from '@oxide/oxide-lib/types.js';

import type { ArchiveRef } from '../archive_ref.js';
import { PermanentError } from '../errors.js';
import { produceArchivedEffectsHints } from '../produce_ancestor_effects_hints.js';
import { fetchPublishedWithdrawals } from '../published_withdrawal.js';
import { fetchSignerApprovalWitness } from '../signer_approval.js';
import type { L1SubmitContext } from '../types.js';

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
): Promise<WithdrawalInputs> {
  const { withdrawals, anchorBlockHash } = await fetchPublishedWithdrawals(node, txHash);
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
    // the matching root slot. Passed through to `OxidePortal.withdraw` / `refundWithdrawal`, which
    // take it as a bigint.
    numCheckpointsInEpoch: BigInt(witness.numCheckpointsInEpoch),
    leafIndex: witness.leafIndex,
    siblingPath: witness.siblingPath.toFields(),
  };
}

/**
 * Compute the outbox membership paths for a freeze-epoch withdraw burn. `frozenPath` is built over
 * the freeze snapshot: the freeze-count root is guaranteed on L1 (written by the proof that proved
 * the freeze checkpoint) and matches the portal's pinned `epochOutHashAtFreezeTime`. `currentPath`
 * defaults to the same tree; pass `claimProofLength` (a landed proof's checkpoint count) to build
 * it over that prefix instead — prover claims verify against the root the claimed proof inserted.
 */
export async function computeFrozenWithdrawalWitness(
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
    claimProofLength?: bigint;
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

  const { epochNumber, blockNumber } = await args.node.getTxReceipt(args.txHash);
  if (epochNumber === undefined || blockNumber === undefined) {
    throw new Error(
      'L2 -> L1 membership witness not available — ensure the checkpoint containing the tx is proven before refunding',
    );
  }
  const [messagesInEpoch, block, txEffect, checkpointsData] = await Promise.all([
    args.node.getL2ToL1Messages(epochNumber),
    args.node.getBlock(blockNumber),
    args.node.getTxEffect(args.txHash),
    args.node.getCheckpointsData({ epoch: epochNumber }),
  ]);
  if (messagesInEpoch.length === 0 || !block || !txEffect) {
    throw new Error('L2 -> L1 membership witness not available — epoch messages, block, or tx effect missing');
  }
  const checkpointIndex = checkpointsData.findIndex(c => c.checkpointNumber === block.checkpointNumber);
  if (checkpointIndex === -1) {
    throw new Error(`Burn block ${blockNumber} checkpoint ${block.checkpointNumber} not found in epoch ${epochNumber}`);
  }
  const blockIndex = block.indexWithinCheckpoint;
  const txIndex = txEffect.txIndexInBlock;

  // Keep only the checkpoints that existed at freeze time; the builder re-pads the epoch tree with
  // zeros for the rest, reproducing the out hash pinned when the portal froze.
  const freezeCheckpoint = await portal.getFreezeCheckpointNumber();
  const frozenCheckpointCount = checkpointsData.filter(c => c.checkpointNumber <= freezeCheckpoint).length;
  if (checkpointIndex >= frozenCheckpointCount) {
    // Both the freeze checkpoint and the burn's checkpoint are immutable, so this can never become valid.
    throw new PermanentError(
      `Burn block ${blockNumber} is in checkpoint ${block.checkpointNumber}, past the freeze checkpoint ` +
        `${freezeCheckpoint}; it is not in the frozen snapshot.`,
    );
  }
  const frozen = computeL2ToL1MembershipWitnessFromMessagesInEpoch(
    messagesInEpoch.slice(0, frozenCheckpointCount),
    messageHash,
    checkpointIndex,
    blockIndex,
    txIndex,
    args.messageIndexInTx,
  );
  const frozenPath = frozen.siblingPath.toFields();

  let currentPath = frozenPath;
  if (args.claimProofLength !== undefined && Number(args.claimProofLength) !== frozenCheckpointCount) {
    const claimCount = Number(args.claimProofLength);
    if (checkpointIndex >= claimCount) {
      throw new Error(
        `Burn block ${blockNumber} is in checkpoint ${block.checkpointNumber}, past the claimed proof's ` +
          `${claimCount}-checkpoint prefix; the claim's proof does not cover it.`,
      );
    }
    currentPath = computeL2ToL1MembershipWitnessFromMessagesInEpoch(
      messagesInEpoch.slice(0, claimCount),
      messageHash,
      checkpointIndex,
      blockIndex,
      txIndex,
    ).siblingPath.toFields();
  }

  return {
    epochNumber,
    // The message's own checkpoint (where the burn landed), NOT the freeze checkpoint.
    checkpointNumber: block.checkpointNumber,
    // Depth of the epoch tree `frozenPath` was built against (one leaf group per checkpoint);
    // `OUTBOX.consume` reads the root slot keyed by it.
    numCheckpointsInEpoch: BigInt(frozenCheckpointCount),
    leafIndex: frozen.leafIndex,
    currentPath,
    frozenPath,
  };
}

/**
 * Build the anchor + ancestry-effects witness the TEE needs to sign the withdrawal finalisation,
 * then sign it. After signing, verifies the TEE's message hash matches what an L1 verifier will
 * recompute from `(l2Token, portal, l1Recipient, amount)` — a mismatch means the inputs were
 * inconsistent and the on-chain call would revert. The same digest covers both `OxidePortal.withdraw`
 * and `OxidePortal.refundWithdrawal`; only the archive root differs (caller's responsibility).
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

  const { effects, hints } = await produceArchivedEffectsHints(node, args.txHash, args.archive);

  // The burn tx's block (hints.txEffectsHints.txBlockHeader) is already authenticated against
  // archive.root by checkAncestorEffectsHintsAtArchiveRoot, so the TEE uses its public data tree
  // root directly.
  const signerApprovalWitness = await fetchSignerApprovalWitness(
    node,
    l2Token,
    signer.publicKey,
    await hints.txEffectsHints.txBlockHeader.hash(),
  );

  const finalization = await signer.signWithdrawalFinalization({
    archiveRoot: args.archive.root,
    creationEffects: effects,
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
