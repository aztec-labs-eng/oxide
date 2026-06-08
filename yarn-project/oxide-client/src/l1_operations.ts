// L1-side portal interactions: wraps the `TEEPortalContract` ABI methods with named-arg
// payloads so callers don't have to remember the positional order, plus the witness lookup
// and TEE finalisation signing the L1 finalize calls need. Each function takes an optional
// `WriteOptions` (forwarded to the portal) and returns the portal's `ContractWriteResult` so
// the caller can grab the L1 tx hash / receipt if they passed `waitForReceipt: true`.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { BlockHash } from '@aztec/stdlib/block';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { computeL2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import type { TxHash, TxReceipt } from '@aztec/stdlib/tx';

import type { ContractWriteResult, DepositEvent, TEEPortalContract, WriteOptions } from '@oxide/l1-contracts';
import { computeStealthRecipientHash } from '@oxide/oxide-lib/content_hash.js';
import { computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';
import type {
  K1NoteSignature,
  SignTokenOperationOutput,
  TeeSigner,
  TokenOperation,
  WithdrawalFinalizationOutput,
} from '@oxide/oxide-lib/types.js';

import { type ArchiveRef, resolveArchive } from './archive_ref.js';
import { buildFrozenDepositRefundProof } from './frozen_deposit.js';
import { buildFrozenNotesRefundProof } from './frozen_notes.js';
import { produceArchivedEffectsHints } from './produce_ancestor_effects_hints.js';
import { fetchPublishedWithdrawals } from './published_withdrawal.js';
import { fetchSignerApprovalWitness } from './signer_approval.js';
import type { NullificationEffectData, SpendMetadataResolver } from './token_operations_collector.js';
import { buildUnprocessedDepositRefundProof } from './unprocessed_deposit.js';

/**
 * Per-submission context shared by the L1 finalize helpers. `portal` is the contract being
 * driven; `node` provides L2 witnesses (outbox membership, ancestry hints); `signer` is the TEE
 * that signs the withdrawal finalisation; `contract` is the L2 token contract address that emitted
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

/**
 * Output of an L2 burn: the receipt, the signed `TokenOperation`, and the TEE sign
 * output (whose `withdrawalSignatures[0]` the L1 finalize signs over). Passed to {@link withdraw} /
 * {@link refundWithdrawal} when the caller still has these artifacts on hand from the
 * burn-side process. A third-party finalizer with only the burn tx hash should use
 * {@link withdrawPublished} / {@link refundPublishedWithdrawal} instead.
 */
export interface WithdrawInitiation {
  receipt: TxReceipt;
  tokenOperation: TokenOperation;
  signOutput: SignTokenOperationOutput;
}

/** Returned from {@link deposit}. Carries the portal's full `ContractWriteResult` (`txHash`,
 *  `receipt`), the decoded `Deposit` event when `waitForReceipt: true` (otherwise `undefined`),
 *  and the freshly-generated `messageSecret` the matching L2 claim must present. */
export type DepositResult = {
  /** Random secret bound to the L1 stealth-recipient hash; the L2 claim must present the same value. */
  messageSecret: Fr;
  /** Decoded Deposit event — undefined when `options.waitForReceipt` was not set. */
  event: DepositEvent | undefined;
} & ContractWriteResult;

/**
 * L1 deposit: locks `amount` of the underlying ERC20 in the portal, addressed (via stealth
 * recipient hash) to `recipient` on L2. `messageSecret` defaults to a fresh random value and is
 * returned so the matching L2 claim can present it.
 */
export async function deposit(
  portal: TEEPortalContract,
  args: {
    recipient: AztecAddress;
    amount: bigint;
    /** Defaults to `Fr.random()`. */
    messageSecret?: Fr;
  },
  options: WriteOptions = {},
): Promise<DepositResult> {
  const messageSecret = args.messageSecret ?? Fr.random();
  const recipientHash = computeStealthRecipientHash(messageSecret, args.recipient);
  const result = await portal.deposit(recipientHash, args.amount, options);
  return { messageSecret, ...result };
}

/**
 * L1 finalize for the normal (non-frozen) withdraw path. Self-contained: computes the L2 -> L1
 * membership witness, signs the withdrawal finalisation, and submits `TEEPortal.withdraw`.
 *
 * Caller must have already proven the burn block on L1 (so the outbox witness is available) and
 * supplies the archive root (e.g. `rollup.archiveAt(burnCheckpoint)`); the helper resolves it to
 * an `ArchiveRef` via `resolveArchive`, which requires the block whose `lastArchive` matches the
 * root to be on the node.
 */
export async function withdraw(
  ctx: L1SubmitContext,
  args: {
    initiation: WithdrawInitiation;
    /** Archive root the burn block belongs to (e.g. the rollup's current proven checkpoint). */
    archiveRoot: Fr;
    /** Index of the withdrawal to finalize within `initiation.tokenOperation.withdrawals`. A burn tx may emit
     *  multiple withdrawals; the caller must pick one explicitly. */
    withdrawalIndex: number;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    { ...(await fromInitiation(args.initiation, args.withdrawalIndex)), archiveRoot: args.archiveRoot },
    options,
  );
}

/**
 * L1 finalize for the normal (non-frozen) withdraw path, when the caller only has the burn tx
 * hash. The burn tx's epoch must already be proven on L1 so the outbox witness is available; the
 * caller resolves the archive that contains the burn (typically `rollup.archiveAt(burnCheckpoint)`).
 * `withdrawalIndex` selects which `publish_withdrawal` log entry to finalize (the burn tx may emit up
 * to `MAX_L2_TO_L1_MSGS_PER_TX` of them).
 */
export async function withdrawPublished(
  ctx: L1SubmitContext,
  args: {
    /** Hash of the L2 transaction that published and burned the withdrawal. */
    txHash: TxHash;
    /** Archive root the burn block belongs to (e.g. the rollup's current proven checkpoint). */
    archiveRoot: Fr;
    /** Index of the published withdrawal entry to finalize. A burn tx may emit multiple
     *  withdrawals; the caller must pick one explicitly. */
    withdrawalIndex: number;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    { ...(await fromPublished(ctx.node, args.txHash, args.withdrawalIndex)), archiveRoot: args.archiveRoot },
    options,
  );
}

/**
 * L1 finalize for the frozen-withdraw path. Self-contained: computes the L2 -> L1 membership
 * witness, signs the frozen withdrawal finalisation, and submits `TEEPortal.refundWithdrawal`.
 *
 * Caller must have already frozen the portal AND proven the burn block before the freeze so
 * the freeze archive includes the burn. `archiveRoot` defaults to `portal.getFreezeArchive()`.
 */
export async function refundWithdrawal(
  ctx: L1SubmitContext,
  args: {
    initiation: WithdrawInitiation;
    /** Root of the archive captured by the frozen portal. Defaults to `portal.getFreezeArchive()`. */
    archiveRoot?: Fr;
    /** Index of the withdrawal to finalize within `initiation.tokenOperation.withdrawals`. A burn tx may emit
     *  multiple withdrawals; the caller must pick one explicitly. */
    withdrawalIndex: number;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    {
      ...(await fromInitiation(args.initiation, args.withdrawalIndex)),
      archiveRoot: await resolveFreezeArchiveRoot(ctx.portal, args.archiveRoot),
      frozen: true,
    },
    options,
  );
}

/**
 * L1 finalize for the frozen-withdraw path, when the caller only has the burn tx hash. The burn
 * must have been proven before the portal froze so its message is present in the frozen outbox
 * boundary. `withdrawalIndex` selects which published withdrawal entry to finalize.
 */
export async function refundPublishedWithdrawal(
  ctx: L1SubmitContext,
  args: {
    /** Hash of the L2 transaction that published and burned the withdrawal. */
    txHash: TxHash;
    /** Root of the archive captured by the frozen portal. Defaults to `portal.getFreezeArchive()`. */
    archiveRoot?: Fr;
    /** Index of the published withdrawal entry to finalize. A burn tx may emit multiple
     *  withdrawals; the caller must pick one explicitly. */
    withdrawalIndex: number;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    {
      ...(await fromPublished(ctx.node, args.txHash, args.withdrawalIndex)),
      archiveRoot: await resolveFreezeArchiveRoot(ctx.portal, args.archiveRoot),
      frozen: true,
    },
    options,
  );
}

/**
 * Frozen-notes refund on the already-frozen portal. Self-contained: builds the TEE-signed
 * finalisation + real refund Noir proof for `owner`'s chosen `notes` (see
 * {@link buildFrozenNotesRefundProof}) and submits `TEEPortal.refundFrozenNotes`. On success the
 * portal recovers the TEE signature, verifies the proof, and transfers the spent amount of
 * underlying ERC20 to `l1Recipient`.
 *
 * Callers pick which notes to escape — enumerate via `getFrozenNotesRefundCandidates` and optionally
 * filter — and supply the per-note spend-metadata resolver. `archiveRoot` defaults to
 * `portal.getFreezeArchive()`.
 */
export async function refundFrozenNotes(
  ctx: L1SubmitContext,
  args: {
    /** Root of the archive the proof verifies against. Defaults to `portal.getFreezeArchive()`. */
    archiveRoot?: Fr;
    /** L2 account whose notes are being escaped. */
    owner: AztecAddress;
    l1Recipient: EthAddress;
    /** Notes to escape, in spend order. Enumerate via `getFrozenNotesRefundCandidates`. */
    notes: NullificationEffectData[];
    resolveSpendMetadata: SpendMetadataResolver;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const archive = await resolveArchive(ctx.node, await resolveFreezeArchiveRoot(ctx.portal, args.archiveRoot));
  const { proof, finalization } = await buildFrozenNotesRefundProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    contract: ctx.contract,
    archive,
    owner: args.owner,
    l1Recipient: args.l1Recipient,
    notes: args.notes,
    resolveSpendMetadata: args.resolveSpendMetadata,
  });
  const amount = args.notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
  return await ctx.portal.refundFrozenNotes(
    args.l1Recipient,
    amount,
    finalization.nullifiers,
    proof,
    finalization.signature,
    options,
  );
}

/**
 * Frozen-deposit refund on the already-frozen portal. Self-contained: builds the TEE-signed
 * finalisation + real Noir proof for a single L1->L2 deposit that never landed on L2 before the
 * portal froze, and submits `TEEPortal.refundFrozenDeposit`. On success the portal recovers
 * the TEE signature, verifies the proof, marks the claim nullifier spent in the shared
 * `$isRefundNullifierSpent` map, and transfers `amount` of underlying ERC20 to `l1Recipient`.
 *
 * `archiveRoot` defaults to `portal.getFreezeArchive()`. The caller must supply the original
 * deposit's `(messageSecret, l2Recipient, amount, messageKey, messageLeafIndex)` plus the
 * `l2Recipient`'s address preimage and master tagging secret key for the second-factor signature.
 */
export async function refundFrozenDeposit(
  ctx: L1SubmitContext,
  args: {
    /** Root of the archive the proof verifies against. Defaults to `portal.getFreezeArchive()`. */
    archiveRoot?: Fr;
    /** L1 address that will be refunded. */
    l1Recipient: EthAddress;
    /** Original deposit's locked amount. */
    amount: bigint;
    /** Stealth secret the depositor passed at deposit time. */
    messageSecret: Fr;
    /** L2 recipient bound into the deposit's stealth recipient hash. */
    l2Recipient: AztecAddress;
    /** `l2Recipient`'s full address preimage. The circuit asserts it hashes to `l2Recipient`. */
    l2RecipientAddressPreimage: CompleteAddress;
    /** `l2Recipient`'s master tagging secret key (`tsk_m`). Used to sign the second-factor digest. */
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    /** `messageKey` from the deposit's `Deposit` event. */
    messageKey: Fr;
    /** `leafIndex` from the deposit's `Deposit` event. */
    messageLeafIndex: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const archive = await resolveArchive(ctx.node, await resolveFreezeArchiveRoot(ctx.portal, args.archiveRoot));
  const { proof, finalization } = await buildFrozenDepositRefundProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    contract: ctx.contract,
    archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    messageSecret: args.messageSecret,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterTaggingSecretKey: args.l2RecipientMasterTaggingSecretKey,
    messageKey: args.messageKey,
    messageLeafIndex: args.messageLeafIndex,
  });
  return await ctx.portal.refundFrozenDeposit(
    args.l1Recipient,
    args.amount,
    finalization.siloedNullifier,
    proof,
    finalization.signature,
    options,
  );
}

export async function refundUnprocessedDeposit(
  ctx: L1SubmitContext,
  args: {
    archiveRoot?: Fr;
    l1Recipient: EthAddress;
    amount: bigint;
    messageSecret: Fr;
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    messageLeafIndex: bigint;
    inboxSiblingPath: Fr[];
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const frozenArchive = await resolveArchive(ctx.node, await resolveFreezeArchiveRoot(ctx.portal, args.archiveRoot));
  const { proof, finalization } = await buildUnprocessedDepositRefundProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    l2Token: ctx.contract,
    frozenArchive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    messageSecret: args.messageSecret,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterTaggingSecretKey: args.l2RecipientMasterTaggingSecretKey,
    messageLeafIndex: args.messageLeafIndex,
  });
  return await ctx.portal.refundUnprocessedDeposit(
    args.l1Recipient,
    args.amount,
    finalization.siloedNullifier,
    finalization.messageHash,
    args.messageLeafIndex,
    args.inboxSiblingPath,
    proof,
    finalization.signature,
    options,
  );
}

// -- Helper functions ------------------------------------------------------------

/**
 * Normalized input shape for {@link submitWithdrawal} — the fields a withdrawal finalization
 * needs regardless of whether they came from the in-memory {@link WithdrawInitiation} or the
 * on-chain {@link fetchPublishedWithdrawals} parse.
 */
interface WithdrawalInputs {
  txHash: TxHash;
  anchorBlockHash: BlockHash;
  withdrawalSignature: K1NoteSignature;
  l1Recipient: EthAddress;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  randomness: Fr;
}

/** Pulls the normalized inputs from `initiation.tokenOperation.withdrawals[withdrawalIndex]` and the matching
 *  withdrawal signature at the same index. */
async function fromInitiation(initiation: WithdrawInitiation, withdrawalIndex: number): Promise<WithdrawalInputs> {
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

/** Pulls the normalized inputs out of the published-withdrawal log at `withdrawalIndex` on the burn tx. */
async function fromPublished(node: AztecNode, txHash: TxHash, withdrawalIndex: number): Promise<WithdrawalInputs> {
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

/** Default archive root for the frozen-path helpers when the caller omits it. */
async function resolveFreezeArchiveRoot(portal: TEEPortalContract, override: Fr | undefined): Promise<Fr> {
  return override ?? (await portal.getFreezeArchive());
}

/**
 * Workhorse for the four withdraw wrappers. Resolves the archive, computes the L2->L1 outbox
 * membership witness, signs the withdrawal finalisation, then dispatches to the right portal method
 * (`withdraw` for `frozen: false`, `refundWithdrawal` for `frozen: true`).
 */
async function submitWithdrawal(
  ctx: L1SubmitContext,
  args: WithdrawalInputs & { archiveRoot: Fr; frozen?: boolean },
  options: WriteOptions,
): Promise<ContractWriteResult> {
  const archive = await resolveArchive(ctx.node, args.archiveRoot);
  const witness = await computeWithdrawalWitness(ctx.portal, {
    node: ctx.node,
    contract: ctx.contract,
    txHash: args.txHash,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    proverTip: args.proverTip,
    randomness: args.randomness,
  });
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: args.txHash,
    anchorBlockHash: args.anchorBlockHash,
    withdrawalSignature: args.withdrawalSignature,
    archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    processorTip: args.processorTip,
    proverTip: args.proverTip,
    randomness: args.randomness,
  });

  if (args.frozen) {
    // `refundWithdrawal` takes the sibling path twice — once for the outbox membership
    // proof, once for the freeze archive — per the portal ABI. They're equal when the message
    // lives at the freeze epoch.
    return await ctx.portal.refundWithdrawal(
      args.l1Recipient,
      args.amount,
      args.processorTip,
      args.proverTip,
      args.randomness,
      witness.epochNumber,
      witness.leafIndex,
      witness.siblingPath,
      witness.siblingPath,
      finalization.withdrawalId,
      finalization.signature,
      options,
    );
  }
  return await ctx.portal.withdraw(
    args.l1Recipient,
    args.amount,
    args.processorTip,
    args.proverTip,
    args.randomness,
    witness.epochNumber,
    witness.leafIndex,
    witness.siblingPath,
    archive.checkpointNumber,
    finalization.withdrawalId,
    finalization.signature,
    options,
  );
}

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
    processorTip: bigint;
    proverTip: bigint;
    randomness: Fr;
  },
) {
  const bridge = {
    l2Bridge: args.contract,
    l1Portal: portal.address,
    rollupVersion: await portal.getRollupVersion(),
    l1ChainId: portal.getChainId(),
  };
  const expectedMessageHash = computeWithdrawMessageHash(bridge, {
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
 * Build the anchor + ancestry-effects witness the TEE needs to sign the withdrawal finalisation, then
 * sign it. After signing, verifies the TEE's message hash matches what an L1 verifier will
 * recompute from `(contract, portal, l1Recipient, amount)` — a mismatch means the inputs were
 * inconsistent and the on-chain call would revert. The same digest covers both `TEEPortal.withdraw`
 * and `TEEPortal.refundWithdrawal`; only the archive root differs (caller's responsibility).
 */
async function signWithdrawFinalization(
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

  const bridge = {
    l2Bridge: contract,
    l1Portal: portal.address,
    rollupVersion: await portal.getRollupVersion(),
    l1ChainId: portal.getChainId(),
  };
  const expectedMessageHash = computeWithdrawMessageHash(bridge, {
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
