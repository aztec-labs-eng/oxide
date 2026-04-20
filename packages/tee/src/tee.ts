import { Fr } from "@aztec/foundation/curves/bn254";
import type { EthAddress } from "@aztec/foundation/eth-address";
import type { AztecAddress } from "@aztec/stdlib/aztec-address";
import {
  computeL1ToL2MessageNullifier,
  computeL2ToL1MessageHash,
  computeSecretHash,
} from "@aztec/stdlib/hash";
import { L1Actor, L1ToL2Message, L2Actor } from "@aztec/stdlib/messaging";

import { INBOX_TREE_HEIGHT, type L1Client, type L2Client } from "./clients.js";
import {
  CONSTANT_SECRET,
  computeStealthRecipientHash,
  getClaimContentHash,
  getWithdrawContentHash,
} from "./content_hash.js";
import {
  buildDepositDigest,
  buildWithdrawalFinalDigest,
  buildWithdrawalInitDigest,
  hashBufferList,
  hashFrList,
  type TeeConfig,
} from "./digest.js";
import { computeRootFromSiblingPath } from "./merkle.js";
import {
  computeSiloedNullifier,
  computeUniqueSiloedNoteHash,
  type NotePreimage,
} from "./note.js";
import { LocalSigner } from "./signer.js";

// Chain-aware Phase 5 TEE. Per-call inputs are user intent + private material;
// everything else (inbox leaf index, L2 block hash, outbox inclusion, finalized
// L1 block) is read off the injected clients. Verification of merkle paths,
// registry membership, and finalized-root matches is still Phase 6.

export type TeeLogger = (message: string) => void;

// Progressive toggles for checks that can't yet pass in an end-to-end
// sandbox run. Each defaults to `true`; set to `false` to downgrade the
// corresponding assertion to a `logger` warning. Flip back to `true` as
// the underlying gap closes (note-randomness workstream).
export type TeeStrictness = {
  // `evening` asserts each `requiredNullifier` is present in the tx
  // effect. Disabled while the credited note's randomness is derived
  // internally by the L2 contract and the TEE's caller-supplied
  // randomness can't reproduce it.
  txNullifiersPresent?: boolean;
  // `evening` asserts each `validNote` is present in the tx effect. Same
  // rationale as `txNullifiersPresent`.
  txNotesPresent?: boolean;
};

export type TeeOpts = {
  signer: LocalSigner;
  l1Client: L1Client;
  l2Client: L2Client;
  config: TeeConfig;
  strictness?: TeeStrictness;
  // Called with a human-readable message when a check is downgraded by
  // `strictness`. Default no-op.
  logger?: TeeLogger;
};

const DEFAULT_STRICTNESS: Required<TeeStrictness> = {
  txNullifiersPresent: true,
  txNotesPresent: true,
};

export type BreakfastInput = {
  recipient: AztecAddress;
  amount: bigint;
  sharedSecret: Fr;
  // Caller-supplied until the note-randomness workstream lands; see
  // `docs/phase-5-tee-notes.md` for the open issue.
  noteRandomness: Fr;
  // Caller asserts where the claim sits in the L1 Inbox subtree (the global
  // `MessageSent.index`) and provides the sibling path (length =
  // `INBOX_TREE_HEIGHT`). The TEE recomputes the message hash from its own
  // inputs and verifies that `(messageHash, siblingPath, subtreeIndex)`
  // sha256-truncs to `Inbox.getRoot(checkpointNumber)`, deriving both
  // `checkpointNumber` and `subtreeIndex` from the global leaf index.
  // Verifying against the L1 root (not an L2-node-asserted root) is the
  // whole point: an untrusted L2 cannot forge inbox inclusion.
  messageLeafIndex: bigint;
  inboxSiblingPath: Buffer[];
};

export type BreakfastOutput = {
  l2BlockHash: Fr;
  depositDigest: Buffer;
  teeSig: Buffer;
  requiredNullifiers: Fr[];
  validNotes: Fr[];
  notesHash: Fr;
  exitsHash: Fr;
};

export type AfternoonInput = {
  notesToExit: NotePreimage[];
  changeNote: NotePreimage | null;
  changeNoteIndex: number;
  nskM: Fr;
  l1Recipient: EthAddress;
  exitAmount: bigint;
};

export type AfternoonOutput = {
  l2BlockHash: Fr;
  withdrawalDigest: Buffer;
  teeSig: Buffer;
  requiredNullifiers: Fr[];
  validNotes: Fr[];
  notesHash: Fr;
  exitsHash: Fr;
};

export type EveningInput = {
  l1Recipient: EthAddress;
  exitAmount: bigint;
  // Caller must pass the exact digest afternoon signed over. The TEE
  // recomputes the expected digest from the other evening inputs and
  // refuses to sign if they disagree - otherwise the final signature
  // could bind to an arbitrary opaque blob instead of the specific
  // withdrawal the tx-effect checks validate.
  withdrawalDigest: Buffer;
  // Approved note / nullifier set from afternoon; the TEE re-checks these
  // against the L2 tx effect before producing the final signature.
  requiredNullifiers: Fr[];
  validNotes: Fr[];
  initiationL2BlockHash: Fr;
  txHash: Fr;
  // Caller asserts which outbox leaf the exit landed in and provides the
  // sibling path. The TEE reconstructs the root from the exit message
  // hash it independently computes and verifies it against the L1 root
  // for the asserted epoch. Mirrors the breakfast inbox pattern - the
  // caller picks the leaf, the TEE proves it.
  outboxEpochNumber: bigint;
  outboxLeafIndex: bigint;
  outboxSiblingPath: Buffer[];
};

export type EveningOutput = {
  signature: Buffer;
  finalDigest: Buffer;
  l1BlockNumber: bigint;
  epochNumber: bigint;
  leafIndex: bigint;
};

export class TEE {
  private readonly strict: Required<TeeStrictness>;

  constructor(private readonly opts: TeeOpts) {
    this.strict = { ...DEFAULT_STRICTNESS, ...(opts.strictness ?? {}) };
  }

  get ethAddress(): EthAddress {
    return this.opts.signer.ethAddress;
  }

  get config(): TeeConfig {
    return this.opts.config;
  }

  get l1Client(): L1Client {
    return this.opts.l1Client;
  }

  get l2Client(): L2Client {
    return this.opts.l2Client;
  }

  get strictness(): Required<TeeStrictness> {
    return this.strict;
  }

  private log(message: string): void {
    this.opts.logger?.(message);
  }

  async breakfast(input: BreakfastInput): Promise<BreakfastOutput> {
    const { config, l1Client, l2Client, signer } = this.opts;

    if (input.inboxSiblingPath.length !== INBOX_TREE_HEIGHT) {
      throw new Error(
        `inbox sibling path length ${input.inboxSiblingPath.length} != expected ${INBOX_TREE_HEIGHT}`,
      );
    }

    const recipientHash = computeStealthRecipientHash(
      input.sharedSecret,
      input.recipient,
      config.l1Portal,
      config.l1ChainId,
    );
    const content = getClaimContentHash(recipientHash, input.amount);
    const secretHash = await computeSecretHash(CONSTANT_SECRET);

    const message = new L1ToL2Message(
      new L1Actor(config.l1Portal, Number(config.l1ChainId)),
      new L2Actor(config.l2Bridge, Number(config.rollupVersion)),
      content,
      secretHash,
      new Fr(input.messageLeafIndex),
    );
    const messageHash = message.hash();
    const messageHashBytes = messageHash.toBuffer();

    const checkpointSize = 1n << BigInt(INBOX_TREE_HEIGHT);
    const checkpointNumber = 1n + input.messageLeafIndex / checkpointSize;
    const subtreeIndex = input.messageLeafIndex % checkpointSize;
    const derivedInboxRoot = computeRootFromSiblingPath(
      messageHashBytes,
      input.inboxSiblingPath,
      subtreeIndex,
    );
    // `getInboxRoot` reads the L1 tip (via `ViemL1Client`'s `readContract`),
    // not a finalized block. An L1 reorg after this read but before the
    // signature is consumed could, in principle, un-seal the checkpoint.
    // Not acting on this for Phase 5 - revisit when we decide whether
    // breakfast should anchor against `getFinalizedBlock()` like `evening`
    // does for the outbox witness.
    const actualInboxRoot = await l1Client.getInboxRoot(checkpointNumber);
    if (!derivedInboxRoot.equals(actualInboxRoot)) {
      throw new Error(
        `inbox root mismatch for checkpoint ${checkpointNumber}: derived=0x${derivedInboxRoot.toString(
          "hex",
        )} actual=0x${actualInboxRoot.toString("hex")}`,
      );
    }
    const messageNullifier = await computeL1ToL2MessageNullifier(
      config.l2Bridge,
      messageHash,
      CONSTANT_SECRET,
    );
    // Under the "kernel is broken" threat model we cannot rely on the L2
    // kernel rejecting a second claim of the same message. If the message
    // nullifier is already in the tree, refuse to sign so a replayed claim
    // cannot ride a fresh TEE attestation.
    if (await l2Client.hasNullifier(messageNullifier)) {
      throw new Error(
        `claim message nullifier ${messageNullifier.toString()} already present on L2 - refusing to sign a replayed deposit`,
      );
    }

    const note: NotePreimage = {
      owner: input.recipient,
      amount: input.amount,
      randomness: input.noteRandomness,
    };

    // TODO: Be aware of the first nullifier and index in Tx here.
    const uniqueNote = await computeUniqueSiloedNoteHash(
      config.l2Bridge,
      note,
      messageNullifier,
      0,
    );

    const requiredNullifiers = [messageNullifier];
    const validNotes = [uniqueNote];

    const l2BlockHash = await l2Client.getBlockHash();
    const depositDigest = buildDepositDigest({
      l2BlockHash,
      requiredNullifiers,
      validNotes,
      config,
    });
    const teeSig = signer.sign(depositDigest);

    return {
      l2BlockHash,
      depositDigest,
      teeSig,
      requiredNullifiers,
      validNotes,
      notesHash: hashFrList(validNotes),
      exitsHash: hashBufferList([]),
    };
  }

  async afternoon(input: AfternoonInput): Promise<AfternoonOutput> {
    const { config, l2Client, signer } = this.opts;

    const requiredNullifiers: Fr[] = [];
    let inAmount = 0n;
    for (const note of input.notesToExit) {
      requiredNullifiers.push(
        await computeSiloedNullifier(config.l2Bridge, note, input.nskM),
      );
      inAmount += note.amount;
    }
    const changeAmount = input.changeNote?.amount ?? 0n;
    const outAmount = changeAmount + input.exitAmount;
    if (inAmount !== outAmount) {
      throw new Error(
        `value conservation failed: in=${inAmount} out=${outAmount}`,
      );
    }

    const validNotes: Fr[] = [];
    if (input.changeNote !== null) {
      if (requiredNullifiers.length === 0) {
        throw new Error(
          "cannot emit a change note without spending at least one note",
        );
      }
      validNotes.push(
        await computeUniqueSiloedNoteHash(
          config.l2Bridge,
          input.changeNote,
          requiredNullifiers[0],
          input.changeNoteIndex,
        ),
      );
    }

    const exitContent = getWithdrawContentHash(
      input.l1Recipient,
      input.exitAmount,
    );
    const exitMessageHash = computeL2ToL1MessageHash({
      l2Sender: config.l2Bridge,
      l1Recipient: config.l1Portal,
      content: exitContent,
      rollupVersion: new Fr(config.rollupVersion),
      chainId: new Fr(config.l1ChainId),
    });
    const validExits = [exitMessageHash.toBuffer()];

    const l2BlockHash = await l2Client.getBlockHash();
    const withdrawalDigest = buildWithdrawalInitDigest({
      l2BlockHash,
      requiredNullifiers,
      validNotes,
      validExits,
      config,
    });
    const teeSig = signer.sign(withdrawalDigest);

    return {
      l2BlockHash,
      withdrawalDigest,
      teeSig,
      requiredNullifiers,
      validNotes,
      notesHash: hashFrList(validNotes),
      exitsHash: hashBufferList(validExits),
    };
  }

  async evening(input: EveningInput): Promise<EveningOutput> {
    const { config, l1Client, l2Client, signer } = this.opts;

    const exitContent = getWithdrawContentHash(
      input.l1Recipient,
      input.exitAmount,
    );
    const messageHashField = computeL2ToL1MessageHash({
      l2Sender: config.l2Bridge,
      l1Recipient: config.l1Portal,
      content: exitContent,
      rollupVersion: new Fr(config.rollupVersion),
      chainId: new Fr(config.l1ChainId),
    });
    const messageHash = messageHashField.toBuffer();
    const validExits = [messageHash];

    const txEffect = await l2Client.getTxEffect(input.txHash);

    if (
      !(await l2Client.isAncestor(
        input.initiationL2BlockHash,
        txEffect.blockHash,
      ))
    ) {
      throw new Error(
        `initiation L2 block ${input.initiationL2BlockHash.toString()} is not an ancestor of tx block ${txEffect.blockHash.toString()}`,
      );
    }

    const txNullifiers = new Set(txEffect.nullifiers.map((n) => n.toString()));
    for (const nullifier of input.requiredNullifiers) {
      if (!txNullifiers.has(nullifier.toString())) {
        const msg = `required nullifier ${nullifier.toString()} missing from tx ${input.txHash.toString()}`;
        if (this.strict.txNullifiersPresent) {
          throw new Error(msg);
        }
        this.log(`[strictness.txNullifiersPresent=false] ${msg}`);
      }
    }

    const txNotes = new Set(txEffect.notes.map((n) => n.toString()));
    for (const note of input.validNotes) {
      if (!txNotes.has(note.toString())) {
        const msg = `valid note ${note.toString()} missing from tx ${input.txHash.toString()}`;
        if (this.strict.txNotesPresent) {
          throw new Error(msg);
        }
        this.log(`[strictness.txNotesPresent=false] ${msg}`);
      }
    }

    if (txEffect.oxideBindings.length !== 1) {
      throw new Error(
        `expected exactly 1 OxideBinding public log, got ${txEffect.oxideBindings.length}`,
      );
    }
    const [binding] = txEffect.oxideBindings;
    const expectedNotesHash = hashFrList(input.validNotes);
    const expectedExitsHash = hashBufferList(validExits);
    if (!binding.notesHash.equals(expectedNotesHash)) {
      throw new Error(
        `OxideBinding notesHash mismatch: binding=${binding.notesHash.toString()} expected=${expectedNotesHash.toString()}`,
      );
    }
    if (!binding.exitsHash.equals(expectedExitsHash)) {
      throw new Error(
        `OxideBinding exitsHash mismatch: binding=${binding.exitsHash.toString()} expected=${expectedExitsHash.toString()}`,
      );
    }

    // Re-derive the afternoon digest from the evening inputs we already
    // validate (tx-bound nullifiers / notes / exit + initiation block)
    // and refuse to sign if the caller-supplied `withdrawalDigest`
    // disagrees. Without this the final signature would cover whatever
    // blob the caller passed, breaking the binding between what
    // afternoon signed and what evening signs.
    const expectedWithdrawalDigest = buildWithdrawalInitDigest({
      l2BlockHash: input.initiationL2BlockHash,
      requiredNullifiers: input.requiredNullifiers,
      validNotes: input.validNotes,
      validExits,
      config,
    });
    if (!expectedWithdrawalDigest.equals(input.withdrawalDigest)) {
      throw new Error(
        `withdrawalDigest mismatch: caller=0x${input.withdrawalDigest.toString(
          "hex",
        )} recomputed=0x${expectedWithdrawalDigest.toString("hex")}`,
      );
    }

    // Verify the caller-supplied outbox witness against the on-chain
    // root. Looking the leaf up by `messageHash` would be last-wins -
    // two withdrawals with the same `(recipient, amount)` produce the
    // same message hash and a hash-keyed index can't tell them apart.
    // Caller picks `(epoch, leafIndex)`, TEE reconstructs.
    const epochNumber = input.outboxEpochNumber;
    const leafIndex = input.outboxLeafIndex;
    const siblingPath = input.outboxSiblingPath;
    const actualOutboxRoot = await l1Client.getOutboxRoot(epochNumber);
    if (siblingPath.length === 0) {
      throw new Error(`outboxSiblingPath must be non-empty`);
    }
    const derivedOutboxRoot = computeRootFromSiblingPath(
      messageHash,
      siblingPath,
      leafIndex,
    );
    if (!derivedOutboxRoot.equals(actualOutboxRoot)) {
      throw new Error(
        `outbox root mismatch for epoch ${epochNumber}: derived=0x${derivedOutboxRoot.toString(
          "hex",
        )} actual=0x${actualOutboxRoot.toString("hex")}`,
      );
    }

    const finalized = await l1Client.getFinalizedBlock();

    const finalDigest = buildWithdrawalFinalDigest({
      withdrawalDigest: input.withdrawalDigest,
      l1BlockNumber: finalized.number,
      l1BlockHash: finalized.hash,
      messageHash,
      epochNumber,
      leafIndex,
    });
    const signature = signer.sign(finalDigest);

    return {
      signature,
      finalDigest,
      l1BlockNumber: finalized.number,
      epochNumber,
      leafIndex,
    };
  }

  static withRandomSigner(opts: Omit<TeeOpts, "signer">): TEE {
    return new TEE({ ...opts, signer: LocalSigner.random() });
  }
}
