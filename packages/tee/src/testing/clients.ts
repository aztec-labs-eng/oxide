import type { Fr } from "@aztec/foundation/curves/bn254";

import {
  INBOX_TREE_HEIGHT,
  type L1Client,
  type L1FinalizedBlock,
  type L1Snapshot,
  type L2Client,
  type L2TxEffect,
} from "../clients.js";
import { MerkleTree } from "../merkle.js";

// In-memory `L1Client` / `L2Client` doubles for unit-testing the TEE.
// Kept under `./testing/` so the production interface surface in
// `clients.ts` stays narrow and consumers cannot pull a fake into a
// real adapter wiring by accident.

export type InboxMessageEntry = {
  messageHash: Buffer;
  leafIndex: bigint;
};

export type OutboxMessageEntry = {
  messageHash: Buffer;
  leafIndex: bigint;
};

export class InMemoryL2Client implements L2Client {
  private readonly txEffects = new Map<string, L2TxEffect>();
  private readonly ancestors = new Map<string, Set<string>>();
  private readonly nullifiers = new Set<string>();

  constructor(public blockHash: Fr) {}

  async getBlockHash(): Promise<Fr> {
    return this.blockHash;
  }

  registerTxEffect(txHash: Fr, effect: L2TxEffect): void {
    this.txEffects.set(txHash.toString(), effect);
    for (const nullifier of effect.nullifiers) {
      this.nullifiers.add(nullifier.toString());
    }
  }

  registerNullifier(nullifier: Fr): void {
    this.nullifiers.add(nullifier.toString());
  }

  async hasNullifier(nullifier: Fr): Promise<boolean> {
    return this.nullifiers.has(nullifier.toString());
  }

  async getTxEffect(txHash: Fr): Promise<L2TxEffect> {
    const hit = this.txEffects.get(txHash.toString());
    if (!hit) {
      throw new Error(`tx effect not registered for txHash=${txHash.toString()}`);
    }
    return hit;
  }

  // Records that `candidate` sits on the canonical chain leading to
  // `descendant`. Equal blocks are always ancestors of themselves.
  registerAncestor(candidate: Fr, descendant: Fr): void {
    const key = descendant.toString();
    const set = this.ancestors.get(key) ?? new Set<string>();
    set.add(candidate.toString());
    this.ancestors.set(key, set);
  }

  async isAncestor(candidate: Fr, descendant: Fr): Promise<boolean> {
    if (candidate.equals(descendant)) {
      return true;
    }
    return this.ancestors.get(descendant.toString())?.has(candidate.toString()) ?? false;
  }
}

export class InMemoryL1Client implements L1Client {
  private readonly inboxTrees = new Map<bigint, MerkleTree>();
  private readonly outboxTrees = new Map<bigint, MerkleTree>();
  private readonly registeredTees = new Set<string>();
  private readonly spentWithdrawals = new Set<string>();

  constructor(public finalized: L1FinalizedBlock) {}

  async isWithdrawalSpent(withdrawalDigest: Buffer): Promise<boolean> {
    return this.spentWithdrawals.has(normalizeDigest(withdrawalDigest));
  }

  async freezeFinalized(): Promise<L1Snapshot> {
    const { number, hash } = this.finalized;
    // Snapshot by value so post-freeze mutations do not leak into the
    // finalized view used by `breakfast` / `evening`.
    const tees = new Set(this.registeredTees);
    const inboxTrees = new Map(this.inboxTrees);
    const outboxTrees = new Map(this.outboxTrees);
    return {
      number,
      hash,
      getInboxRoot: (checkpointNumber) =>
        Promise.resolve(readTreeRoot(inboxTrees, checkpointNumber, "inbox checkpoint")),
      getOutboxRoot: (epochNumber) =>
        Promise.resolve(readTreeRoot(outboxTrees, epochNumber, "outbox epoch")),
      isRegisteredTee: (address) =>
        Promise.resolve(tees.has(normalizeTeeAddress(address))),
    };
  }

  registerTee(address: Buffer): void {
    this.registeredTees.add(normalizeTeeAddress(address));
  }

  revokeTee(address: Buffer): void {
    this.registeredTees.delete(normalizeTeeAddress(address));
  }

  registerSpentWithdrawal(withdrawalDigest: Buffer): void {
    this.spentWithdrawals.add(normalizeDigest(withdrawalDigest));
  }

  // Seals a checkpoint tree from an ordered batch of inbox entries. Each entry
  // is stored at `leafIndex % 2^INBOX_TREE_HEIGHT`; remaining slots are zero.
  // The global `leafIndex` encodes `checkpointNumber * SIZE + subtreeIndex`
  // (with a +1 offset for the 1-checkpoint lag on the real contract), so
  // callers only supply the global index and this helper derives the rest.
  registerInboxCheckpoint(checkpointNumber: bigint, entries: InboxMessageEntry[]): void {
    const size = 1n << BigInt(INBOX_TREE_HEIGHT);
    const leaves: Buffer[] = new Array(Number(size)).fill(null).map(() => Buffer.alloc(32));
    for (const entry of entries) {
      const subtree = entry.leafIndex % size;
      const expectedCheckpoint = 1n + entry.leafIndex / size;
      if (expectedCheckpoint !== checkpointNumber) {
        throw new Error(
          `entry leafIndex=${entry.leafIndex} belongs to checkpoint ${expectedCheckpoint}, not ${checkpointNumber}`,
        );
      }
      leaves[Number(subtree)] = entry.messageHash;
    }
    this.inboxTrees.set(checkpointNumber, new MerkleTree(INBOX_TREE_HEIGHT, leaves));
  }

  // Test-only helper: the caller / orchestrator is expected to know
  // `leafIndex` (it's emitted in `MessageSent.index`) and hand the path to
  // `TEE.breakfast`. Tests use this to read the path out of the tree they
  // just sealed.
  getInboxSiblingPath(leafIndex: bigint): Buffer[] {
    const size = 1n << BigInt(INBOX_TREE_HEIGHT);
    const checkpoint = 1n + leafIndex / size;
    const subtree = leafIndex % size;
    const tree = this.inboxTrees.get(checkpoint);
    if (!tree) {
      throw new Error(`inbox checkpoint ${checkpoint} not sealed`);
    }
    return tree.siblingPath(subtree);
  }

  async getInboxRoot(checkpointNumber: bigint): Promise<Buffer> {
    const tree = this.inboxTrees.get(checkpointNumber);
    if (!tree) {
      throw new Error(`inbox checkpoint ${checkpointNumber} not sealed`);
    }
    return tree.root;
  }

  // Seals an outbox epoch tree at a given height. Height is per-epoch on the
  // real rollup; tests pick one large enough for their entries.
  registerOutboxEpoch(
    epochNumber: bigint,
    height: number,
    entries: OutboxMessageEntry[],
  ): void {
    const size = 1n << BigInt(height);
    const leaves: Buffer[] = new Array(Number(size)).fill(null).map(() => Buffer.alloc(32));
    for (const entry of entries) {
      if (entry.leafIndex < 0n || entry.leafIndex >= size) {
        throw new Error(
          `entry leafIndex=${entry.leafIndex} out of range for height ${height}`,
        );
      }
      leaves[Number(entry.leafIndex)] = entry.messageHash;
    }
    this.outboxTrees.set(epochNumber, new MerkleTree(height, leaves));
  }

  // Test-only helper: the caller / orchestrator is expected to know
  // `(epochNumber, leafIndex)` and supply the sibling path to
  // `TEE.evening`. Tests use this to read the path out of the tree they
  // just sealed.
  getOutboxSiblingPath(epochNumber: bigint, leafIndex: bigint): Buffer[] {
    const tree = this.outboxTrees.get(epochNumber);
    if (!tree) {
      throw new Error(`outbox epoch ${epochNumber} not sealed`);
    }
    return tree.siblingPath(leafIndex);
  }

  async getOutboxRoot(epochNumber: bigint): Promise<Buffer> {
    const tree = this.outboxTrees.get(epochNumber);
    if (!tree) {
      throw new Error(`outbox epoch ${epochNumber} not sealed`);
    }
    return tree.root;
  }
}

// 20-byte lowercase hex so Buffer instances from different sources (eth
// address, recovered ECDSA signer, owner-supplied key) key the same entry.
function normalizeTeeAddress(address: Buffer): string {
  if (address.length !== 20) {
    throw new Error(`tee address must be 20 bytes, got ${address.length}`);
  }
  return address.toString("hex").toLowerCase();
}

function normalizeDigest(digest: Buffer): string {
  if (digest.length !== 32) {
    throw new Error(`withdrawal digest must be 32 bytes, got ${digest.length}`);
  }
  return digest.toString("hex").toLowerCase();
}

function readTreeRoot(
  trees: Map<bigint, MerkleTree>,
  key: bigint,
  label: string,
): Buffer {
  const tree = trees.get(key);
  if (!tree) {
    throw new Error(`${label} ${key} not sealed`);
  }
  return tree.root;
}
