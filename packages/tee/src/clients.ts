import type { Fr } from "@aztec/foundation/curves/bn254";

import { MerkleTree } from "./merkle.js";

// Minimal chain-facing surface the TEE depends on. Phase 5 uses the in-memory
// fakes below; production wiring uses the viem (L1) + AztecNode (L2) adapters
// under `./adapters/`. Keep the interfaces narrow so integration clients only
// implement what the TEE actually reads.

// Height of each L1 Inbox checkpoint subtree (`Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT`).
// Inbox emits `MessageSent(checkpointNumber, index, hash, rollingHash)`; the
// TEE reconstructs the checkpoint's sibling path from those events and
// verifies against `Inbox.getRoot(checkpointNumber)`. Checking on L1 (not
// against an L2-node-asserted root) is deliberate: the whole point of the
// TEE signing only over L1-verifiable state is that an untrusted L2 node
// cannot forge inbox inclusion.
export const INBOX_TREE_HEIGHT = 10;

export type L1FinalizedBlock = {
  number: bigint;
  hash: Buffer;
};

export interface L1Client {
  getFinalizedBlock(): Promise<L1FinalizedBlock>;
  getInboxRoot(checkpointNumber: bigint): Promise<Buffer>;
  getOutboxRoot(epochNumber: bigint): Promise<Buffer>;
  // Checks TeeRegistry membership for a signer address. `blockNumber` pins
  // the read so evening's registry check uses the same snapshot as the
  // L1 block hash baked into the final digest.
  isRegisteredTee(address: Buffer, blockNumber: bigint): Promise<boolean>;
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
  // Block hash used to pin the TEE digest. Reference policy is the latest
  // block the node exposes.
  getBlockHash(): Promise<Fr>;
  getTxEffect(txHash: Fr): Promise<L2TxEffect>;
  // True if `candidate` is an ancestor of (or equal to) `descendant` on the
  // canonical L2 chain.
  isAncestor(candidate: Fr, descendant: Fr): Promise<boolean>;
  // True if `nullifier` is already in the L2 nullifier tree at the node's
  // latest view. Used by `breakfast` to refuse signing a deposit attestation
  // for a message whose claim-nullifier has already been inserted - under
  // the "kernel is broken" threat model the TEE cannot rely on the kernel's
  // own duplicate-nullifier rejection to catch replays.
  hasNullifier(nullifier: Fr): Promise<boolean>;
}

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
  private readonly outboxTrees = new Map<bigint, MerkleTree>();
  private readonly registeredTees = new Set<string>();

  constructor(public finalized: L1FinalizedBlock) {}

  async getFinalizedBlock(): Promise<L1FinalizedBlock> {
    return this.finalized;
  }

  registerTee(address: Buffer): void {
    this.registeredTees.add(normalizeTeeAddress(address));
  }

  revokeTee(address: Buffer): void {
    this.registeredTees.delete(normalizeTeeAddress(address));
  }

  async isRegisteredTee(address: Buffer, _blockNumber: bigint): Promise<boolean> {
    return this.registeredTees.has(normalizeTeeAddress(address));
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
