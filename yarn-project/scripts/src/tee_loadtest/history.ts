import { Fr } from '@aztec-labs/aztec.js/fields';
import { SpongeBlob } from '@aztec-labs/blob-lib';
import {
  type BlockBlobData,
  NUM_BLOCK_END_BLOB_FIELDS,
  encodeBlockBlobData,
  encodeTxBlobData,
} from '@aztec-labs/blob-lib/encoding';
import {
  ARCHIVE_HEIGHT,
  DomainSeparator,
  L1_TO_L2_MSG_TREE_HEIGHT,
  NULLIFIER_TREE_HEIGHT,
  PUBLIC_DATA_TREE_HEIGHT,
} from '@aztec-labs/constants';
import { BlockNumber, SlotNumber, TreeLeafIndex } from '@aztec-labs/foundation/branded-types';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import type { MembershipWitness } from '@aztec-labs/foundation/trees';
import { EthAddress } from '@aztec-labs/stdlib/block';
import {
  AppendOnlyTreeSnapshot,
  NullifierLeaf,
  NullifierLeafPreimage,
  NullifierMembershipWitness,
  PublicDataTreeLeaf,
  PublicDataTreeLeafPreimage,
  PublicDataWitness,
} from '@aztec-labs/stdlib/trees';
import { BlockHeader, GlobalVariables, PartialStateReference, StateReference, TxEffect } from '@aztec-labs/stdlib/tx';

import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import { computeDepositMessageHash } from '@oxide/oxide-lib/deposit_message_hashing.js';
import { computeSignerApprovalLeafSlot } from '@oxide/oxide-lib/hash.js';
import { encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';
import { SparseTree } from '@oxide/oxide-lib/testing/sparse_tree.js';
import type {
  K1NoteSignature,
  OutboxWithdrawal,
  PortalDomain,
  SpentDeposit,
  TxEffectsHints,
} from '@oxide/oxide-lib/types.js';

import { type SyntheticOwner, makeSyntheticOwner } from './accounts.js';
import { CreationTee, type FabricatedWithdrawal, buildCreationTx } from './creation_tx.js';

/** A spendable note plus the position of its creation tx inside the fabricated anchor block. */
export interface SpendableNote {
  txIndexInBlock: number;
  amount: Fr;
  randomness: Fr;
  uniqueNoteHash: Fr;
  /** The note's owner. Every note of a spend history has the same owner: a frozen-notes refund needs one signer. */
  owner: SyntheticOwner;
  signature: K1NoteSignature;
}

/**
 * Artifacts every refund flow needs on top of a history: the anchor block proven to be the frozen archive's
 * rightmost leaf, and a nullifier tree that proves any fabricated nullifier unspent.
 */
export interface FrozenTip {
  frozenArchiveRoot: Fr;
  /** Proves the anchor is the archive tip: its hash at `blockNumber` in the frozen root, zero there in its own. */
  tipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /** Valid low-leaf witness for every fabricated nullifier, since all of them exceed the single seeded leaf. */
  absentNullifierWitness: NullifierMembershipWitness;
}

/**
 * A fabricated chain fragment sufficient for `signTokenOperation` spends: the anchor block is also the creation
 * block (first in its checkpoint, so the sponge starts from init), its archive holds the metadata anchor hash and
 * the previous block, and its public data tree approves the creation TEE. All spends of one history share these
 * hints; only `txIndexInBlock` differs per spend.
 */
export interface SpendHistory extends FrozenTip {
  portalDomain: PortalDomain;
  anchorBlockHeader: BlockHeader;
  sharedHints: TxEffectsHints;
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  signerApprovalWitness: PublicDataWitness;
  notes: SpendableNote[];
  /** Withdrawals the creation tx emitted, ready for `signWithdrawalFinalization`. */
  createdWithdrawals: FabricatedWithdrawal[];
  /**
   * Tx-effects hints proven against `frozenArchiveRoot` instead of the anchor's own `lastArchive`. The two roots
   * differ at the anchor's leaf, so the previous-block witness differs too and cannot be shared with `sharedHints`.
   */
  archivedHints: TxEffectsHints;
  /** Metadata anchor hash's witness in the frozen root — what withdrawal finalization proves it against. */
  frozenMetadataAnchorWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
}

/** Spendable deposits against a fabricated L1->L2 message tree, plus the anchor header carrying its root. */
export interface DepositHistory extends FrozenTip {
  portalDomain: PortalDomain;
  anchorBlockHeader: BlockHeader;
  deposits: SpentDeposit[];
  /** Recipients in deposit order — refunds need their passkeys to sign the auth message. */
  recipients: SyntheticOwner[];
  /** First message index the fabricated tree has not filled: an unprocessed-deposit refund must sit at or above it. */
  unprocessedLeafIndexBase: number;
  /** Per-deposit inclusion witness for the deposit message, in deposit order. */
  depositMessageWitnesses: MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>[];
}

const PREV_BLOCK_NUMBER = 1;
const ANCHOR_BLOCK_NUMBER = 2;

/** Globals for a fabricated header at `height`. */
export function globalsFrom(domain: PortalDomain, height: number): GlobalVariables {
  return GlobalVariables.empty({
    chainId: new Fr(domain.l1ChainId),
    version: new Fr(domain.rollupVersion),
    blockNumber: BlockNumber(height),
    slotNumber: SlotNumber(height),
  });
}

/** Value per fabricated input. Large enough that a single input still splits across the maximum output count. */
export const INPUT_UNIT_AMOUNT = 1_000_000n;

/**
 * Nullifier tree seeded with the single low leaf `(1, next → 0)`. `nextIndex === 0` marks it rightmost, so it is a
 * valid low leaf for every nullifier above 1 — one witness proves any fabricated nullifier unspent.
 */
async function buildAbsentNullifierTree(): Promise<{ root: Fr; witness: NullifierMembershipWitness }> {
  const preimage = new NullifierLeafPreimage(new NullifierLeaf(new Fr(1)), Fr.ZERO, 0n);
  const leafHash = await poseidon2Hash(preimage.toHashInputs());
  const tree = await SparseTree.build(NULLIFIER_TREE_HEIGHT, [leafHash], DomainSeparator.NULLIFIER_MERKLE);
  return { root: tree.root, witness: new NullifierMembershipWitness(0n, preimage, tree.siblingPathObject(0)) };
}

/**
 * Archive containing `anchorBlockHash` at the anchor's own block number, where the anchor's `lastArchive` holds zero
 * at that index. Both roots therefore share one sibling path, which is exactly what the frozen-tip assertion checks.
 */
async function buildFrozenArchive(
  lastArchiveLeaves: Fr[],
  anchorBlockHash: Fr,
  anchorBlockNumber: number,
): Promise<{ root: Fr; tipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>; tree: SparseTree }> {
  const leaves = [...lastArchiveLeaves];
  while (leaves.length < anchorBlockNumber) {
    leaves.push(Fr.ZERO);
  }
  leaves[anchorBlockNumber] = anchorBlockHash;
  const tree = await SparseTree.build(ARCHIVE_HEIGHT, leaves, DomainSeparator.MERKLE_HASH);
  return { root: tree.root, tipWitness: tree.membershipWitness(anchorBlockNumber), tree };
}

/** Filler tx shapes used to pad the block's blob fields towards the target size, coarse first then fine. */
const FILLER_SHAPES = [
  {
    numNoteHashes: 32,
    numNullifiers: 32,
    numPrivateLogs: 4,
    numPublicDataWrites: 4,
    numL2ToL1Msgs: 1,
    numPublicCallsPerTx: 0,
    numContractClassLogs: 0,
  },
  {
    numNoteHashes: 1,
    numNullifiers: 1,
    numPrivateLogs: 0,
    numPublicDataWrites: 0,
    numL2ToL1Msgs: 0,
    numPublicCallsPerTx: 0,
    numContractClassLogs: 0,
  },
];

export async function buildSpendHistory(args: {
  portalDomain: PortalDomain;
  creationTxs: number;
  notesPerTx: number;
  /** Total blob fields to aim for (capped at the sponge maximum); padding never goes over. */
  targetBlobFields: number;
  /** Withdrawals the creation tx emits, so `signWithdrawalFinalization` has something to finalize. */
  withdrawalsInCreationTx?: number;
}): Promise<SpendHistory> {
  const { portalDomain } = args;
  const creationTee = new CreationTee();
  // Stands in for the hash of the (older) block the creation operation anchored to.
  const metadataAnchorHash = Fr.random();
  // One owner for every note: a frozen-notes refund is authorized by the single owner of all its notes, and a
  // spend of several notes by one user is the realistic shape anyway.
  const owner = await makeSyntheticOwner();

  const txs: TxEffect[] = [];
  const notes: SpendableNote[] = [];
  const createdWithdrawals: FabricatedWithdrawal[] = [];
  // Only the first creation tx carries withdrawals; finalization proves one message at a time.
  const withdrawalsPerTx = args.withdrawalsInCreationTx ?? 0;
  for (let t = 0; t < args.creationTxs; t++) {
    const withdrawals: OutboxWithdrawal[] =
      t === 0
        ? Array.from({ length: withdrawalsPerTx }, () => {
            const recipient = EthAddress.random();
            const userPayload = encodePlainWithdrawalPayload({ recipient, relayerTip: 0n });
            return {
              executor: EthAddress.random(),
              userPayloadHash: getUserPayloadHash(userPayload),
              amount: INPUT_UNIT_AMOUNT,
              proverTip: 0n,
              randomness: Fr.random(),
            };
          })
        : [];
    const {
      effect,
      notes: txNotes,
      withdrawals: txWithdrawals,
    } = await buildCreationTx({
      portal: portalDomain,
      creationTee,
      metadataAnchorHash,
      owner,
      amounts: Array.from({ length: args.notesPerTx }, () => INPUT_UNIT_AMOUNT),
      withdrawals,
    });
    txs.push(effect);
    createdWithdrawals.push(...txWithdrawals);
    notes.push(
      ...txNotes.map(note => ({
        txIndexInBlock: t,
        amount: note.amount,
        randomness: note.randomness,
        uniqueNoteHash: note.uniqueNoteHash,
        owner: note.owner,
        signature: note.signature,
      })),
    );
  }

  const cap = Math.min(args.targetBlobFields, SpongeBlob.MAX_FIELDS);
  let numFields =
    txs.reduce((acc, tx) => acc + encodeTxBlobData(tx.toTxBlobData()).length, 0) + NUM_BLOCK_END_BLOB_FIELDS;
  if (numFields > cap) {
    throw new Error(`creation txs alone need ${numFields} blob fields, over the target/cap ${cap}`);
  }
  for (const shape of FILLER_SHAPES) {
    for (;;) {
      const filler = await TxEffect.random(shape);
      const len = encodeTxBlobData(filler.toTxBlobData()).length;
      if (numFields + len > cap) {
        break;
      }
      txs.push(filler);
      numFields += len;
    }
  }

  const previousBlockHeader = BlockHeader.empty({
    globalVariables: globalsFrom(portalDomain, PREV_BLOCK_NUMBER),
  });
  const previousBlockHash = new Fr((await previousBlockHeader.hash()).toBuffer());
  const archive = await SparseTree.build(
    ARCHIVE_HEIGHT,
    [metadataAnchorHash, previousBlockHash],
    DomainSeparator.MERKLE_HASH,
  );

  const approvalSlot = await computeSignerApprovalLeafSlot(portalDomain.l2Token, creationTee.publicKey);
  const approvalPreimage = new PublicDataTreeLeafPreimage(new PublicDataTreeLeaf(approvalSlot, new Fr(1)), Fr.ZERO, 0n);
  const approvalLeafHash = await poseidon2Hash(approvalPreimage.toHashInputs());
  const publicDataTree = await SparseTree.build(
    PUBLIC_DATA_TREE_HEIGHT,
    [approvalLeafHash],
    DomainSeparator.PUBLIC_DATA_MERKLE,
  );
  const signerApprovalWitness = new PublicDataWitness(0n, approvalPreimage, publicDataTree.siblingPathObject(0));
  const nullifiers = await buildAbsentNullifierTree();

  const blockBlobData: BlockBlobData = {
    txs: txs.map(tx => tx.toTxBlobData()),
    blockEndMarker: { timestamp: 0n, blockNumber: BlockNumber(ANCHOR_BLOCK_NUMBER), numTxs: txs.length },
    blockEndStateField: {
      l1ToL2MessageNextAvailableLeafIndex: TreeLeafIndex(0),
      noteHashNextAvailableLeafIndex: TreeLeafIndex(0),
      nullifierNextAvailableLeafIndex: TreeLeafIndex(0),
      publicDataNextAvailableLeafIndex: TreeLeafIndex(0),
      totalManaUsed: 0n,
    },
    lastArchiveRoot: archive.root,
    noteHashRoot: Fr.ZERO,
    nullifierRoot: nullifiers.root,
    publicDataRoot: publicDataTree.root,
    l1ToL2MessageRoot: Fr.ZERO,
  };
  const blockBlobFields = encodeBlockBlobData(blockBlobData);

  const sponge = SpongeBlob.init();
  await sponge.absorb(blockBlobFields);
  const spongeBlobHash = await sponge.squeeze();

  const emptyState = StateReference.empty();
  const anchorBlockHeader = BlockHeader.empty({
    lastArchive: new AppendOnlyTreeSnapshot(archive.root, TreeLeafIndex(2)),
    state: new StateReference(
      emptyState.l1ToL2MessageTree,
      new PartialStateReference(
        emptyState.partial.noteHashTree,
        new AppendOnlyTreeSnapshot(nullifiers.root, TreeLeafIndex(1)),
        new AppendOnlyTreeSnapshot(publicDataTree.root, TreeLeafIndex(1)),
      ),
    ),
    spongeBlobHash,
    globalVariables: globalsFrom(portalDomain, ANCHOR_BLOCK_NUMBER),
  });

  const sharedHints: TxEffectsHints = {
    txBlockHeader: anchorBlockHeader,
    previousBlockHeader,
    previousBlockArchiveMembershipWitness: archive.membershipWitness(1),
    checkpointBlobFields: blockBlobFields,
    txBlockStartOffset: 0,
    txIndexInBlock: 0,
  };

  const anchorBlockHash = new Fr((await anchorBlockHeader.hash()).toBuffer());
  const frozen = await buildFrozenArchive(
    [metadataAnchorHash, previousBlockHash],
    anchorBlockHash,
    ANCHOR_BLOCK_NUMBER,
  );

  return {
    portalDomain,
    anchorBlockHeader,
    sharedHints,
    anchorBlockHashMembershipWitness: archive.membershipWitness(0),
    signerApprovalWitness,
    notes,
    createdWithdrawals,
    frozenArchiveRoot: frozen.root,
    tipWitness: frozen.tipWitness,
    absentNullifierWitness: nullifiers.witness,
    archivedHints: { ...sharedHints, previousBlockArchiveMembershipWitness: frozen.tree.membershipWitness(1) },
    frozenMetadataAnchorWitness: frozen.tree.membershipWitness(0),
  };
}

export async function buildDepositHistory(args: {
  portalDomain: PortalDomain;
  numDeposits: number;
  amount: bigint;
}): Promise<DepositHistory> {
  const { portalDomain } = args;
  const recipients = await Promise.all(Array.from({ length: args.numDeposits }, makeSyntheticOwner));
  const messageHashes = await Promise.all(
    recipients.map((recipient, i) =>
      computeDepositMessageHash(portalDomain, {
        sharedSecretSalt: new Fr(i + 1),
        recipient: recipient.completeAddress.address,
        amount: args.amount,
        messageLeafIndex: new Fr(i),
      }),
    ),
  );
  const tree = await SparseTree.build(L1_TO_L2_MSG_TREE_HEIGHT, messageHashes, DomainSeparator.MERKLE_HASH);
  const nullifiers = await buildAbsentNullifierTree();
  // Archive holding two filler ancestors, so the anchor sits at ANCHOR_BLOCK_NUMBER exactly as in a spend history.
  const archiveLeaves = [Fr.random(), Fr.random()];
  const archive = await SparseTree.build(ARCHIVE_HEIGHT, archiveLeaves, DomainSeparator.MERKLE_HASH);

  const deposits: SpentDeposit[] = recipients.map((recipient, i) => ({
    recipient: recipient.completeAddress.address,
    recipientAddressPreimage: recipient.completeAddress,
    masterNullifierHidingKey: recipient.masterNullifierHidingKey,
    amount: args.amount,
    sharedSecretSalt: new Fr(i + 1),
    messageLeafIndex: BigInt(i),
    siblingPath: tree.siblingPath(i) as SpentDeposit['siblingPath'],
  }));

  const emptyState = StateReference.empty();
  const anchorBlockHeader = BlockHeader.empty({
    lastArchive: new AppendOnlyTreeSnapshot(archive.root, TreeLeafIndex(ANCHOR_BLOCK_NUMBER)),
    state: new StateReference(
      new AppendOnlyTreeSnapshot(tree.root, TreeLeafIndex(args.numDeposits)),
      new PartialStateReference(
        emptyState.partial.noteHashTree,
        new AppendOnlyTreeSnapshot(nullifiers.root, TreeLeafIndex(1)),
        emptyState.partial.publicDataTree,
      ),
    ),
    globalVariables: globalsFrom(portalDomain, ANCHOR_BLOCK_NUMBER),
  });

  const anchorBlockHash = new Fr((await anchorBlockHeader.hash()).toBuffer());
  const frozen = await buildFrozenArchive(archiveLeaves, anchorBlockHash, ANCHOR_BLOCK_NUMBER);

  return {
    portalDomain,
    anchorBlockHeader,
    deposits,
    recipients,
    unprocessedLeafIndexBase: args.numDeposits,
    depositMessageWitnesses: deposits.map((_, i) => tree.membershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>(i)),
    frozenArchiveRoot: frozen.root,
    tipWitness: frozen.tipWitness,
    absentNullifierWitness: nullifiers.witness,
  };
}
