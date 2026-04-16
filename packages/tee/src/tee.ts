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

export type TeeOpts = {
  signer: LocalSigner;
  l1Client: L1Client;
  l2Client: L2Client;
  config: TeeConfig;
};

export type BreakfastInput = {
  recipient: AztecAddress;
  amount: bigint;
  sharedSecret: Fr;
  // Caller-supplied until the note-randomness workstream lands; see
  // `docs/phase-5-tee-notes.md` for the open issue.
  noteRandomness: Fr;
  // Caller asserts where on the inbox tree the claim sits and provides the
  // sibling path. The TEE recomputes the message hash from its own inputs and
  // verifies that `(messageHash, siblingPath, leafIndex)` hashes to the root
  // the L1 client returns for the corresponding checkpoint.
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
  withdrawalDigest: Buffer;
  // Approved note / nullifier set from afternoon; the TEE re-checks these
  // against the L2 tx effect before producing the final signature.
  requiredNullifiers: Fr[];
  validNotes: Fr[];
  initiationL2BlockHash: Fr;
  txHash: Fr;
};

export type EveningOutput = {
  signature: Buffer;
  finalDigest: Buffer;
  l1BlockNumber: bigint;
  epochNumber: bigint;
  leafIndex: bigint;
};

export class TEE {
  constructor(private readonly opts: TeeOpts) {}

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

    const note: NotePreimage = {
      owner: input.recipient,
      amount: input.amount,
      randomness: input.noteRandomness,
    };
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
      throw new Error(`value conservation failed: in=${inAmount} out=${outAmount}`);
    }

    const validNotes: Fr[] = [];
    if (input.changeNote !== null) {
      if (requiredNullifiers.length === 0) {
        throw new Error("cannot emit a change note without spending at least one note");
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

    const exitContent = getWithdrawContentHash(input.l1Recipient, input.exitAmount);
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

    const exitContent = getWithdrawContentHash(input.l1Recipient, input.exitAmount);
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

    if (!(await l2Client.isAncestor(input.initiationL2BlockHash, txEffect.blockHash))) {
      throw new Error(
        `initiation L2 block ${input.initiationL2BlockHash.toString()} is not an ancestor of tx block ${txEffect.blockHash.toString()}`,
      );
    }

    const txNullifiers = new Set(txEffect.nullifiers.map((n) => n.toString()));
    for (const nullifier of input.requiredNullifiers) {
      if (!txNullifiers.has(nullifier.toString())) {
        throw new Error(
          `required nullifier ${nullifier.toString()} missing from tx ${input.txHash.toString()}`,
        );
      }
    }

    const txNotes = new Set(txEffect.notes.map((n) => n.toString()));
    for (const note of input.validNotes) {
      if (!txNotes.has(note.toString())) {
        throw new Error(
          `valid note ${note.toString()} missing from tx ${input.txHash.toString()}`,
        );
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

    const { epochNumber, leafIndex, siblingPath } = await l1Client.findOutboxInclusion(
      messageHash,
    );
    const derivedOutboxRoot = computeRootFromSiblingPath(
      messageHash,
      siblingPath,
      leafIndex,
    );
    const actualOutboxRoot = await l1Client.getOutboxRoot(epochNumber);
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
