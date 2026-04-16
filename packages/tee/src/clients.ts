import type { Fr } from "@aztec/foundation/curves/bn254";

import { MerkleTree } from "./merkle.js";

// Minimal chain-facing surface the TEE depends on. Phase 5 uses the in-memory
// fakes below; Phase 6 will back these with viem (L1) and a PXE / Aztec node
// handle (L2). Keep the interfaces narrow so integration clients only implement
// what the TEE actually reads.

// Height of each inbox checkpoint tree, matching `phase-5-tee.md`. Exposed so
// the TEE can derive checkpoint / subtree index from a global leaf index.
export const INBOX_TREE_HEIGHT = 10;

export type L1FinalizedBlock = {
  number: bigint;
  hash: Buffer;
};

export type OutboxInclusion = {
  epochNumber: bigint;
  leafIndex: bigint;
  siblingPath: Buffer[];
};

export interface L1Client {
  getFinalizedBlock(): Promise<L1FinalizedBlock>;
  getInboxRoot(checkpointNumber: bigint): Promise<Buffer>;
  findOutboxInclusion(messageHash: Buffer): Promise<OutboxInclusion>;
  getOutboxRoot(epochNumber: bigint): Promise<Buffer>;
}

// Public log emitted by the L2 bridge at withdrawal-init time, binding the
// approved note set / exit set into a tx-observable commitment the TEE can
// cross-check against its own digest inputs.
export type OxideBinding = {
  notesHash: Fr;
  exitsHash: Fr;
};

export type L2TxEffect = {
  blockHash: Fr;
  nullifiers: Fr[];
  notes: Fr[];
  oxideBindings: OxideBinding[];
};

export interface L2Client {
  // Block hash used to pin the TEE digest. Reference policy is the latest proven block.
  getBlockHash(): Promise<Fr>;
  getTxEffect(txHash: Fr): Promise<L2TxEffect>;
  // True if `candidate` is an ancestor of (or equal to) `descendant` on the
  // canonical L2 chain.
  isAncestor(candidate: Fr, descendant: Fr): Promise<boolean>;
}

export class InMemoryL2Client implements L2Client {
  private readonly txEffects = new Map<string, L2TxEffect>();
  private readonly ancestors = new Map<string, Set<string>>();

  constructor(public blockHash: Fr) {}

  async getBlockHash(): Promise<Fr> {
    return this.blockHash;
  }

  registerTxEffect(txHash: Fr, effect: L2TxEffect): void {
    this.txEffects.set(txHash.toString(), effect);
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

export type InboxMessageEntry = {
  messageHash: Buffer;
  leafIndex: bigint;
};

export type OutboxMessageEntry = {
  messageHash: Buffer;
  leafIndex: bigint;
};

export class InMemoryL1Client implements L1Client {
  private readonly inboxTrees = new Map<bigint, MerkleTree>();
  private readonly outboxIndex = new Map<string, { epochNumber: bigint; leafIndex: bigint }>();
  private readonly outboxTrees = new Map<bigint, MerkleTree>();

  constructor(public finalized: L1FinalizedBlock) {}

  async getFinalizedBlock(): Promise<L1FinalizedBlock> {
    return this.finalized;
  }

  // Seals a checkpoint tree from an ordered batch of inbox entries. Each entry
  // is stored at `leafIndex % 2^INBOX_TREE_HEIGHT`; remaining slots are zero.
  // Tests call this once per checkpoint after computing the full message hash
  // (which depends on the global leaf index) the same way the TEE does.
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

  // Test-only helper: the caller (user / orchestrator) is expected to know the
  // leaf index of the message they're claiming and fetch the path from L1
  // themselves, then pass both into `TEE.breakfast`. Tests use this to read
  // the path out of the in-memory tree they just sealed.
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
      this.outboxIndex.set(outboxKey(entry.messageHash), {
        epochNumber,
        leafIndex: entry.leafIndex,
      });
    }
    this.outboxTrees.set(epochNumber, new MerkleTree(height, leaves));
  }

  async findOutboxInclusion(messageHash: Buffer): Promise<OutboxInclusion> {
    const hit = this.outboxIndex.get(outboxKey(messageHash));
    if (!hit) {
      throw new Error(
        `outbox message not registered for hash=0x${messageHash.toString("hex")}`,
      );
    }
    const tree = this.outboxTrees.get(hit.epochNumber);
    if (!tree) {
      throw new Error(`outbox epoch ${hit.epochNumber} not sealed`);
    }
    return {
      epochNumber: hit.epochNumber,
      leafIndex: hit.leafIndex,
      siblingPath: tree.siblingPath(hit.leafIndex),
    };
  }

  async getOutboxRoot(epochNumber: bigint): Promise<Buffer> {
    const tree = this.outboxTrees.get(epochNumber);
    if (!tree) {
      throw new Error(`outbox epoch ${epochNumber} not sealed`);
    }
    return tree.root;
  }
}

function outboxKey(messageHash: Buffer): string {
  return messageHash.toString("hex");
}
