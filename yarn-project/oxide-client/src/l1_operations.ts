// L1-side portal interactions: wraps the `TEEPortalContract` ABI methods with named-arg
// payloads so callers don't have to remember the positional order, plus the witness lookup
// and TEE finalisation signing the L1 finalize calls need. Each function takes an optional
// `WriteOptions` (forwarded to the portal) and returns the portal's `ContractWriteResult` so
// the caller can grab the L1 tx hash / receipt if they passed `waitForReceipt: true`.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { CheckpointNumber } from '@aztec/foundation/branded-types';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { L2Block } from '@aztec/stdlib/block';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { computeL2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import type { TxHash, TxReceipt } from '@aztec/stdlib/tx';

import type { ContractWriteResult, DepositEvent, TEEPortalContract, WriteOptions } from '@oxide/l1-contracts';
import { computeStealthRecipientHash, getWithdrawContentHash } from '@oxide/tee/oxide/content_hash.js';
import type { ExitFinalizationOutput, SignTokenOperationOutput, TeeSigner, TokenOperation } from '@oxide/tee/types.js';

import { buildForcedExitProof } from './forced_exit.js';
import { produceArchivedEffectsHints } from './produce_ancestor_effects_hints.js';
import { fetchSignerApprovalWitness } from './signer_approval.js';
import type { NullificationEffectData, SpendMetadataResolver } from './token_operations_collector.js';

/**
 * Per-submission context shared by the L1 finalize helpers. `portal` is the contract being
 * driven; `node` provides L2 witnesses (outbox membership, ancestry hints); `signer` is the TEE
 * that signs the exit finalisation; `contract` is the L2 token contract address that emitted
 * the burn or owns the notes. Mirrors `L2SubmitContext` in spirit: anything stable across many
 * calls of an L1 op lives here, anything per-call (recipient, amount, archive…) stays in `args`.
 */
export interface L1SubmitContext {
  portal: TEEPortalContract;
  node: AztecNode;
  signer: TeeSigner;
  /** Address of the L2 token contract. */
  contract: AztecAddress;
}

/** Minimum archive info `signWithdrawFinalization` / the L1 finalize helpers need: the archive
 *  root, the checkpoint it was committed at, and the two surrounding L2 blocks (used as the
 *  operation anchor and the membership-witness reference). */
export interface ArchiveRef {
  root: Fr;
  checkpointNumber: CheckpointNumber;
  /** Last L2 block of the checkpoint; used as the operation anchor by the forced-exit proof. */
  checkpointEndBlock: L2Block;
  /** Block whose `lastArchive.root` equals `root`; used as the membership witness reference. */
  witnessReferenceBlock: L2Block;
}

/**
 * Output of the L2 burn step (`bridge.withdraw` / `l2Ops.submit` with a single `withdraw` op):
 * the receipt, the signed `TokenOperation`, and the TEE sign output (whose `exitSignatures[0]`
 * the L1 finalize signs over). Passed back into `completeWithdraw` / `completeFrozenWithdraw`
 * to drive the L1 side of the flow.
 */
export interface WithdrawInitiation {
  receipt: TxReceipt;
  tokenOperation: TokenOperation;
  signOutput: SignTokenOperationOutput;
}

/** Returned from {@link deposit}. Carries the portal's full `ContractWriteResult` (`txHash`,
 *  `receipt`), the decoded `Deposit` event when `waitForReceipt: true` (otherwise `undefined`),
 *  and the freshly-generated `sharedSecret` the matching L2 claim must present. */
export type DepositResult = {
  /** Random secret bound to the L1 stealth-recipient hash; the L2 claim must present the same value. */
  sharedSecret: Fr;
  /** Decoded Deposit event — undefined when `options.waitForReceipt` was not set. */
  event: DepositEvent | undefined;
} & ContractWriteResult;

/**
 * L1 deposit: locks `amount` of the underlying ERC20 in the portal, addressed (via stealth
 * recipient hash) to `recipient` on L2. `sharedSecret` defaults to a fresh random value and is
 * returned so the matching L2 claim can present it.
 */
export async function deposit(
  portal: TEEPortalContract,
  args: {
    recipient: AztecAddress;
    amount: bigint;
    /** Defaults to `Fr.random()`. */
    sharedSecret?: Fr;
  },
  options: WriteOptions = {},
): Promise<DepositResult> {
  const sharedSecret = args.sharedSecret ?? Fr.random();
  const recipientHash = computeStealthRecipientHash(sharedSecret, args.recipient, portal.address, portal.getChainId());
  const result = await portal.deposit(recipientHash, args.amount, Buffer.alloc(0), options);
  return { sharedSecret, ...result };
}

/**
 * L1 finalize for the normal (non-frozen) withdraw path. Self-contained: computes the L2 -> L1
 * membership witness, signs the exit finalisation, and submits `TEEPortal.withdraw`.
 *
 * Caller must have already proven the burn block on L1 (so the outbox witness is available)
 * and resolved the archive that contains it (`archive.root` / `archive.witnessReferenceBlock`).
 */
export async function withdraw(
  ctx: L1SubmitContext,
  args: {
    initiation: WithdrawInitiation;
    /** Archive the burn block belongs to (e.g. the rollup's current proven checkpoint). */
    archive: ArchiveRef;
    l1Recipient: EthAddress;
    amount: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const witness = await computeWithdrawalWitness(ctx.portal, {
    node: ctx.node,
    contract: ctx.contract,
    txHash: args.initiation.receipt.txHash,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
  });
  const finalization = await signWithdrawFinalization({
    node: ctx.node,
    signer: ctx.signer,
    contract: ctx.contract,
    initiation: args.initiation,
    archive: args.archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    frozen: false,
  });

  return await ctx.portal.withdraw(
    args.l1Recipient,
    args.amount,
    witness.epochNumber,
    witness.leafIndex,
    witness.siblingPath,
    args.archive.checkpointNumber,
    finalization.initiationDigest,
    finalization.signature,
    options,
  );
}

/**
 * L1 finalize for the frozen-withdraw path. Self-contained: computes the L2 -> L1 membership
 * witness, signs the frozen exit finalisation, and submits `TEEPortal.withdrawPendingMessage`.
 *
 * Caller must have already frozen the portal AND proven the burn block before the freeze so
 * the freeze archive includes the burn. The witness sibling path is passed twice — once for
 * the outbox membership proof, once for the freeze archive — per the portal ABI.
 */
export async function withdrawPendingMessage(
  ctx: L1SubmitContext,
  args: {
    initiation: WithdrawInitiation;
    /** The archive the portal captured at freeze time. */
    archive: ArchiveRef;
    l1Recipient: EthAddress;
    amount: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const witness = await computeWithdrawalWitness(ctx.portal, {
    node: ctx.node,
    contract: ctx.contract,
    txHash: args.initiation.receipt.txHash,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
  });
  const finalization = await signWithdrawFinalization({
    node: ctx.node,
    signer: ctx.signer,
    contract: ctx.contract,
    initiation: args.initiation,
    archive: args.archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    frozen: true,
  });

  return await ctx.portal.withdrawPendingMessage(
    args.l1Recipient,
    args.amount,
    witness.epochNumber,
    witness.leafIndex,
    witness.siblingPath,
    witness.siblingPath,
    finalization.initiationDigest,
    finalization.signature,
    options,
  );
}

/**
 * Forced-exit on the already-frozen portal. Self-contained: builds the TEE-signed finalisation +
 * real escape-door Noir proof for `owner`'s chosen `notes` (see {@link buildForcedExitProof})
 * and submits `TEEPortal.withdrawFrozenNotes`. On success the portal recovers the TEE signature,
 * verifies the proof, and transfers the spent amount of underlying ERC20 to `l1Recipient`.
 *
 * Callers pick which notes to escape — enumerate via `getForcedExitCandidates` and optionally filter
 * — and supply the per-note spend-metadata resolver. Use `expectedAmount` to sanity-check the
 * notes' sum.
 */
export async function withdrawFrozenNotes(
  ctx: L1SubmitContext,
  args: {
    /** Archive the proof verifies against — typically the portal's freeze archive. */
    archive: ArchiveRef;
    /** L2 account whose notes are being escaped. */
    owner: AztecAddress;
    l1Recipient: EthAddress;
    /** Notes to escape, in spend order. Enumerate via `getForcedExitCandidates`. */
    notes: NullificationEffectData[];
    resolveSpendMetadata: SpendMetadataResolver;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const { proof, finalization } = await buildForcedExitProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    contract: ctx.contract,
    archive: args.archive,
    owner: args.owner,
    l1Recipient: args.l1Recipient,
    notes: args.notes,
    resolveSpendMetadata: args.resolveSpendMetadata,
  });
  const amount = args.notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
  return await ctx.portal.withdrawFrozenNotes(
    args.l1Recipient,
    amount,
    finalization.nullifiers,
    proof,
    finalization.signature,
    options,
  );
}

// -- Helper functions ------------------------------------------------------------

/**
 * Compute the L2 -> L1 outbox membership witness for a finalised withdraw burn. One-shot —
 * caller must have already ensured the epoch containing the burn message is proven (the witness
 * is only available after the burn's epoch lands in the rollup's outbox).
 */
async function computeWithdrawalWitness(
  portal: TEEPortalContract,
  args: {
    node: AztecNode;
    /** Address of the L2 contract that emitted the burn (the `l2Sender` of the outbox message). */
    contract: AztecAddress;
    /** Hash of the L2 transaction initiating the withdraw. */
    txHash: TxHash;
    l1Recipient: EthAddress;
    amount: bigint;
  },
) {
  const expectedContent = getWithdrawContentHash(args.l1Recipient, args.amount);
  const expectedMessageHash = computeL2ToL1MessageHash({
    l2Sender: args.contract,
    l1Recipient: portal.address,
    content: expectedContent,
    rollupVersion: new Fr(await portal.getRollupVersion()),
    chainId: new Fr(portal.getChainId()),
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
 * Build the anchor + ancestry-effects witness the TEE needs to sign the exit finalisation, then
 * sign it (frozen vs normal). The caller must have already resolved an archive (`archive.root` /
 * `archive.witnessReferenceBlock`) the burn block is an ancestor of — see `completeWithdraw`
 * (normal: rollup's current proven checkpoint) and `completeFrozenWithdraw` (frozen: the
 * archive the portal captured at freeze time).
 */
async function signWithdrawFinalization(args: {
  node: AztecNode;
  signer: TeeSigner;
  /** Address of the L2 contract that emitted the burn. */
  contract: AztecAddress;
  initiation: WithdrawInitiation;
  archive: ArchiveRef;
  l1Recipient: EthAddress;
  amount: bigint;
  /** `true` to call `signFrozenExitFinalization`, `false` for `signExitFinalization`. */
  frozen: boolean;
}): Promise<ExitFinalizationOutput> {
  const operationAnchorBlockHash = await args.initiation.tokenOperation.anchorBlockHeader.hash();
  const archiveAnchorBlockHash = await args.archive.witnessReferenceBlock.hash();
  const anchorBlockHashMembershipWitness = await args.node.getBlockHashMembershipWitness(
    archiveAnchorBlockHash,
    operationAnchorBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(`Operation anchor block ${operationAnchorBlockHash} is not in archive ${args.archive.root}`);
  }

  const { effects, hints } = await produceArchivedEffectsHints(
    args.node,
    args.initiation.receipt.txHash,
    args.archive.root,
  );

  // The burn tx's block (hints.txEffectsHints.txBlockHeader) is already authenticated against
  // archive.root by checkAncestorEffectsHintsAtArchiveRoot, so the TEE uses its public data tree
  // root directly.
  const signerApprovalWitness = await fetchSignerApprovalWitness(
    args.node,
    args.contract,
    args.signer.publicKey.x,
    args.signer.publicKey.y,
    await hints.txEffectsHints.txBlockHeader.hash(),
  );

  const finalizationInput = {
    archiveRoot: args.archive.root,
    creationEffects: effects,
    hints,
    signature: args.initiation.signOutput.exitSignatures[0],
    exit: { l1Recipient: args.l1Recipient, amount: args.amount },
    anchorBlockHashMembershipWitness,
    signerApprovalWitness,
  };
  return args.frozen
    ? args.signer.signFrozenExitFinalization(finalizationInput)
    : args.signer.signExitFinalization(finalizationInput);
}
