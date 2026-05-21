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
  ExitFinalizationOutput,
  K1NoteSignature,
  SignTokenOperationOutput,
  TeeSigner,
  TokenOperation,
} from '@oxide/oxide-lib/types.js';

import { type ArchiveRef, resolveArchive } from './archive_ref.js';
import { buildFrozenMessageEscapeDoorProof } from './frozen_message.js';
import { buildFrozenNotesEscapeDoorProof } from './frozen_notes.js';
import { produceArchivedEffectsHints } from './produce_ancestor_effects_hints.js';
import { fetchPublishedWithdrawal } from './published_withdrawal.js';
import { fetchSignerApprovalWitness } from './signer_approval.js';
import type { NullificationEffectData, SpendMetadataResolver } from './token_operations_collector.js';
import { buildUnprocessedMessageEscapeDoorProof } from './unprocessed_message.js';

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

/**
 * Output of an L2 burn: the receipt, the signed `TokenOperation`, and the TEE sign
 * output (whose `exitSignatures[0]` the L1 finalize signs over). Passed to {@link withdraw} /
 * {@link withdrawPendingMessage} when the caller still has these artifacts on hand from the
 * burn-side process. A third-party finalizer with only the burn tx hash should use
 * {@link withdrawPublished} / {@link withdrawPublishedPendingMessage} instead.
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
    l1Recipient: EthAddress;
    amount: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    { ...(await fromInitiation(args.initiation, args)), archiveRoot: args.archiveRoot },
    options,
  );
}

/**
 * L1 finalize for the normal (non-frozen) withdraw path, when the caller only has the burn tx
 * hash. The burn tx must contain exactly one published withdrawal log (`publish_withdrawal`) and
 * its epoch must already be proven on L1 so the outbox witness is available; the caller resolves
 * the archive that contains the burn (typically `rollup.archiveAt(burnCheckpoint)`).
 */
export async function withdrawPublished(
  ctx: L1SubmitContext,
  args: {
    /** Hash of the L2 transaction that published and burned the withdrawal. */
    txHash: TxHash;
    /** Archive root the burn block belongs to (e.g. the rollup's current proven checkpoint). */
    archiveRoot: Fr;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    { ...(await fromPublished(ctx.node, args.txHash)), archiveRoot: args.archiveRoot },
    options,
  );
}

/**
 * L1 finalize for the frozen-withdraw path. Self-contained: computes the L2 -> L1 membership
 * witness, signs the frozen exit finalisation, and submits `TEEPortal.withdrawPendingMessage`.
 *
 * Caller must have already frozen the portal AND proven the burn block before the freeze so
 * the freeze archive includes the burn. `archiveRoot` defaults to `portal.getFreezeArchive()`.
 */
export async function withdrawPendingMessage(
  ctx: L1SubmitContext,
  args: {
    initiation: WithdrawInitiation;
    /** Root of the archive captured by the frozen portal. Defaults to `portal.getFreezeArchive()`. */
    archiveRoot?: Fr;
    l1Recipient: EthAddress;
    amount: bigint;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    {
      ...(await fromInitiation(args.initiation, args)),
      archiveRoot: await resolveFreezeArchiveRoot(ctx.portal, args.archiveRoot),
      frozen: true,
    },
    options,
  );
}

/**
 * L1 finalize for the frozen-withdraw path, when the caller only has the burn tx hash. The burn
 * tx must contain exactly one published withdrawal log (`publish_withdrawal`), and the burn must
 * have been proven before the portal froze so its message is present in the frozen outbox
 * boundary.
 */
export async function withdrawPublishedPendingMessage(
  ctx: L1SubmitContext,
  args: {
    /** Hash of the L2 transaction that published and burned the withdrawal. */
    txHash: TxHash;
    /** Root of the archive captured by the frozen portal. Defaults to `portal.getFreezeArchive()`. */
    archiveRoot?: Fr;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  return await submitWithdrawal(
    ctx,
    {
      ...(await fromPublished(ctx.node, args.txHash)),
      archiveRoot: await resolveFreezeArchiveRoot(ctx.portal, args.archiveRoot),
      frozen: true,
    },
    options,
  );
}

/**
 * Frozen-notes forced exit on the already-frozen portal. Self-contained: builds the TEE-signed
 * finalisation + real escape-door Noir proof for `owner`'s chosen `notes` (see
 * {@link buildFrozenNotesEscapeDoorProof}) and submits `TEEPortal.withdrawFrozenNotes`. On success the
 * portal recovers the TEE signature, verifies the proof, and transfers the spent amount of
 * underlying ERC20 to `l1Recipient`.
 *
 * Callers pick which notes to escape — enumerate via `getFrozenNotesEscapeDoorCandidates` and optionally
 * filter — and supply the per-note spend-metadata resolver. `archiveRoot` defaults to
 * `portal.getFreezeArchive()`.
 */
export async function withdrawFrozenNotes(
  ctx: L1SubmitContext,
  args: {
    /** Root of the archive the proof verifies against. Defaults to `portal.getFreezeArchive()`. */
    archiveRoot?: Fr;
    /** L2 account whose notes are being escaped. */
    owner: AztecAddress;
    l1Recipient: EthAddress;
    /** Notes to escape, in spend order. Enumerate via `getFrozenNotesEscapeDoorCandidates`. */
    notes: NullificationEffectData[];
    resolveSpendMetadata: SpendMetadataResolver;
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const archive = await resolveArchive(ctx.node, await resolveFreezeArchiveRoot(ctx.portal, args.archiveRoot));
  const { proof, finalization } = await buildFrozenNotesEscapeDoorProof(ctx.portal, {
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
  return await ctx.portal.withdrawFrozenNotes(
    args.l1Recipient,
    amount,
    finalization.nullifiers,
    proof,
    finalization.signature,
    options,
  );
}

/**
 * Frozen-message exit on the already-frozen portal. Self-contained: builds the TEE-signed
 * finalisation + real Noir proof for a single L1->L2 deposit that never landed on L2 before the
 * portal froze, and submits `TEEPortal.withdrawFrozenMessage`. On success the portal recovers
 * the TEE signature, verifies the proof, marks the claim nullifier spent in the shared
 * `$isForcedExitNullifierSpent` map, and transfers `amount` of underlying ERC20 to `l1Recipient`.
 *
 * `archiveRoot` defaults to `portal.getFreezeArchive()`. The caller must supply the original
 * deposit's `(sharedSecret, l2Recipient, amount, messageKey, messageLeafIndex)` plus the
 * `l2Recipient`'s address preimage and master tagging secret key for the second-factor signature.
 */
export async function withdrawFrozenMessage(
  ctx: L1SubmitContext,
  args: {
    /** Root of the archive the proof verifies against. Defaults to `portal.getFreezeArchive()`. */
    archiveRoot?: Fr;
    /** L1 address that will be refunded. */
    l1Recipient: EthAddress;
    /** Original deposit's locked amount. */
    amount: bigint;
    /** Stealth secret the depositor passed at deposit time. */
    sharedSecret: Fr;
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
  const { proof, finalization } = await buildFrozenMessageEscapeDoorProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    contract: ctx.contract,
    archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    sharedSecret: args.sharedSecret,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterTaggingSecretKey: args.l2RecipientMasterTaggingSecretKey,
    messageKey: args.messageKey,
    messageLeafIndex: args.messageLeafIndex,
  });
  return await ctx.portal.withdrawFrozenMessage(
    args.l1Recipient,
    args.amount,
    finalization.siloedNullifier,
    proof,
    finalization.signature,
    options,
  );
}

/**
 * Unprocessed-deposit exit on the already-frozen portal. Builds the TEE-signed finalisation +
 * real Noir proof for a single L1->L2 deposit that landed in the L1 inbox but was never
 * absorbed into a proven L2 block before freeze, and submits
 * `TEEPortal.withdrawUnprocessedMessage`. On success the portal verifies inbox membership of
 * `messageHash` against `INBOX.getRoot(checkpoint)`, recovers the TEE signature, verifies the
 * proof, marks `messageHash` refunded in `$isUnprocessedMessageRefunded`, and transfers
 * `amount` of underlying ERC20 to `l1Recipient`.
 *
 * The caller also supplies the `l2Recipient`'s address preimage and master tagging secret key
 * for the second-factor Schnorr signature the circuit verifies under `tpk_m`.
 *
 * `inboxSiblingPath` is the Merkle path proving `messageHash` is at `(messageLeafIndex %
 * SUBTREE_SIZE)` in the L1 Inbox's per-checkpoint tree. The L1 Inbox does not expose a
 * sibling-path query on its own ABI; callers must reconstruct it from `MessageSent` events on
 * the inbox contract (one tree per checkpoint, height 10, sha256ToField hashing). This is
 * deliberately left to the caller so this helper stays viem-agnostic.
 */
export async function withdrawUnprocessedMessage(
  ctx: L1SubmitContext,
  args: {
    /** Root of the archive the proof verifies against. Defaults to `portal.getFreezeArchive()`. */
    archiveRoot?: Fr;
    /** Refund target on L1. */
    l1Recipient: EthAddress;
    /** Original deposit's locked amount. */
    amount: bigint;
    /** Stealth secret the depositor passed at deposit time. */
    sharedSecret: Fr;
    /** L2 recipient bound into the deposit's stealth recipient hash. */
    l2Recipient: AztecAddress;
    /** `l2Recipient`'s full address preimage. The circuit asserts it hashes to `l2Recipient`. */
    l2RecipientAddressPreimage: CompleteAddress;
    /** `l2Recipient`'s master tagging secret key (`tsk_m`). Used to sign the second-factor digest. */
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    /** `leafIndex` from the deposit's `Deposit` event. */
    messageLeafIndex: bigint;
    /** Merkle sibling path against `INBOX.getRoot(checkpoint)`. Caller-reconstructed from L1 events. */
    inboxSiblingPath: Fr[];
  },
  options: WriteOptions = {},
): Promise<ContractWriteResult> {
  const archive = await resolveArchive(ctx.node, await resolveFreezeArchiveRoot(ctx.portal, args.archiveRoot));
  const { proof, finalization } = await buildUnprocessedMessageEscapeDoorProof(ctx.portal, {
    node: ctx.node,
    signer: ctx.signer,
    contract: ctx.contract,
    archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
    sharedSecret: args.sharedSecret,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientMasterTaggingSecretKey: args.l2RecipientMasterTaggingSecretKey,
    messageLeafIndex: args.messageLeafIndex,
  });
  return await ctx.portal.withdrawUnprocessedMessage(
    args.l1Recipient,
    args.amount,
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
 * on-chain {@link fetchPublishedWithdrawal} parse.
 */
interface WithdrawalInputs {
  txHash: TxHash;
  anchorBlockHash: BlockHash;
  exitSignature: K1NoteSignature;
  l1Recipient: EthAddress;
  amount: bigint;
}

/** Pulls the normalized inputs out of an in-memory `WithdrawInitiation` plus the caller-passed
 *  `(l1Recipient, amount)`. */
async function fromInitiation(
  initiation: WithdrawInitiation,
  args: { l1Recipient: EthAddress; amount: bigint },
): Promise<WithdrawalInputs> {
  return {
    txHash: initiation.receipt.txHash,
    anchorBlockHash: await initiation.tokenOperation.anchorBlockHeader.hash(),
    exitSignature: initiation.signOutput.exitSignatures[0],
    l1Recipient: args.l1Recipient,
    amount: args.amount,
  };
}

/** Pulls the normalized inputs out of the published-withdrawal log on the burn tx. */
async function fromPublished(node: AztecNode, txHash: TxHash): Promise<WithdrawalInputs> {
  const published = await fetchPublishedWithdrawal(node, txHash);
  return {
    txHash,
    anchorBlockHash: published.anchorBlockHash,
    exitSignature: published.signature,
    l1Recipient: published.l1Recipient,
    amount: published.amount,
  };
}

/** Default archive root for the frozen-path helpers when the caller omits it. */
async function resolveFreezeArchiveRoot(portal: TEEPortalContract, override: Fr | undefined): Promise<Fr> {
  return override ?? (await portal.getFreezeArchive());
}

/**
 * Workhorse for the four withdraw wrappers. Resolves the archive, computes the L2->L1 outbox
 * membership witness, signs the exit finalisation, then dispatches to the right portal method
 * (`withdraw` for `frozen: false`, `withdrawPendingMessage` for `frozen: true`).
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
  });
  const finalization = await signWithdrawFinalization(ctx, {
    txHash: args.txHash,
    anchorBlockHash: args.anchorBlockHash,
    exitSignature: args.exitSignature,
    archive,
    l1Recipient: args.l1Recipient,
    amount: args.amount,
  });

  if (args.frozen) {
    // `withdrawPendingMessage` takes the sibling path twice — once for the outbox membership
    // proof, once for the freeze archive — per the portal ABI. They're equal when the message
    // lives at the freeze epoch.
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
  return await ctx.portal.withdraw(
    args.l1Recipient,
    args.amount,
    witness.epochNumber,
    witness.leafIndex,
    witness.siblingPath,
    archive.checkpointNumber,
    finalization.initiationDigest,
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
 * sign it. After signing, verifies the TEE's message hash matches what an L1 verifier will
 * recompute from `(contract, portal, l1Recipient, amount)` — a mismatch means the inputs were
 * inconsistent and the on-chain call would revert. The same digest covers both `TEEPortal.withdraw`
 * and `TEEPortal.withdrawPendingMessage`; only the archive root differs (caller's responsibility).
 */
async function signWithdrawFinalization(
  { portal, node, signer, contract }: L1SubmitContext,
  args: {
    /** Hash of the L2 burn tx; used to look up ancestry-effects hints. */
    txHash: TxHash;
    /** Hash of the burn-side anchor block (operation anchor). */
    anchorBlockHash: BlockHash;
    /** TEE exit signature. */
    exitSignature: K1NoteSignature;
    archive: ArchiveRef;
    l1Recipient: EthAddress;
    amount: bigint;
  },
): Promise<ExitFinalizationOutput> {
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

  const finalization = await signer.signExitFinalization({
    archiveRoot: args.archive.root,
    creationEffects: effects,
    hints,
    signature: args.exitSignature,
    exit: { l1Recipient: args.l1Recipient, amount: args.amount },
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
  });
  if (!finalization.messageHash.equals(expectedMessageHash)) {
    throw new Error('Finalization message hash does not match expected L2→L1 message hash.');
  }
  return finalization;
}
