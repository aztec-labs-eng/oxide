import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { BlockHash } from '@aztec/stdlib/block';
import { computeL2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import type { TxHash, TxReceipt } from '@aztec/stdlib/tx';

import type { TEEPortalContract } from '@oxide/l1-contracts';
import { computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';
import type {
  K1NoteSignature,
  SignTokenOperationOutput,
  TokenOperation,
  WithdrawalFinalizationOutput,
} from '@oxide/oxide-lib/types.js';

import type { ArchiveRef } from '../archive_ref.js';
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
    throw new Error(
      `withdrawalIndex ${withdrawalIndex} out of range (operation has ${initiation.tokenOperation.withdrawals.length} withdrawals)`,
    );
  }
  const withdrawalSignature = initiation.signOutput.withdrawalSignatures[withdrawalIndex];
  if (!withdrawalSignature) {
    throw new Error(`No withdrawal signature at index ${withdrawalIndex}`);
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
    throw new Error(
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
  portal: TEEPortalContract,
  args: {
    node: AztecNode;
    /** Address of the L2 contract that emitted the burn (the `l2Sender` of the outbox message). */
    contract: AztecAddress;
    /** Hash of the L2 transaction initiating the withdraw. */
    txHash: TxHash;
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    proverTip: bigint;
    randomness: Fr;
  },
) {
  const portalContext = {
    l2Portal: args.contract,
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
  const witness = await computeL2ToL1MembershipWitness(args.node, expectedMessageHash, args.txHash);
  if (!witness) {
    throw new Error(
      'L2 -> L1 membership witness not available — ensure the checkpoint containing the tx is proven before calling withdraw',
    );
  }
  return {
    epochNumber: witness.epochNumber,
    leafIndex: witness.leafIndex,
    siblingPath: witness.siblingPath.toFields(),
  };
}

/**
 * Build the anchor + ancestry-effects witness the TEE needs to sign the withdrawal finalisation,
 * then sign it. After signing, verifies the TEE's message hash matches what an L1 verifier will
 * recompute from `(contract, portal, l1Recipient, amount)` — a mismatch means the inputs were
 * inconsistent and the on-chain call would revert. The same digest covers both `TEEPortal.withdraw`
 * and `TEEPortal.refundWithdrawal`; only the archive root differs (caller's responsibility).
 */
export async function signWithdrawFinalization(
  { portal, node, signer, contract }: L1SubmitContext,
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
  const archiveAnchorBlockHash = await args.archive.witnessReferenceBlock.hash();
  const anchorBlockHashMembershipWitness = await node.getBlockHashMembershipWitness(
    archiveAnchorBlockHash,
    args.anchorBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(`Operation anchor block ${args.anchorBlockHash} is not in archive ${args.archive.root}`);
  }

  const { effects, hints } = await produceArchivedEffectsHints(node, args.txHash, args.archive.root);

  // The burn tx's block (hints.txEffectsHints.txBlockHeader) is already authenticated against
  // archive.root by checkAncestorEffectsHintsAtArchiveRoot, so the TEE uses its public data tree
  // root directly.
  const signerApprovalWitness = await fetchSignerApprovalWitness(
    node,
    contract,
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
    l2Portal: contract,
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
    throw new Error('Finalization message hash does not match expected L2→L1 message hash.');
  }
  return finalization;
}
